require('dotenv').config();

const db = require('../db');
const {
    enviarConfirmacaoEncomenda
} = require('../services/email.candidate-outbox-v2');

const INTERVALO_MS = 30_000;
const LIMITE_TENTATIVAS = 8;
const TEMPO_ABANDONO_MINUTOS = 10;
const LOTE_MAXIMO = 10;
const NOME_BLOQUEIO = 'ellas_email_outbox_worker';

let lockConnection = null;
let lockAdquirido = false;
let ocupado = false;
let temporizador = null;
let temporizadorBloqueio = null;
let encerrando = false;
let encerramentoPromise = null;
let inicializacaoPromise = null;
let encerramentoDbPromise = null;

function encerrarPool() {
    if (!encerramentoDbPromise) {
        encerramentoDbPromise = db.end();
    }
    return encerramentoDbPromise;
}

function obterIntervaloSegundos(tentativa) {
    return Math.min(30 * (2 ** Math.max(0, tentativa - 1)), 3600);
}

function perderBloqueio(error) {
    if (!lockAdquirido) return;

    lockAdquirido = false;
    encerrando = true;

    if (temporizador) clearInterval(temporizador);
    if (temporizadorBloqueio) clearInterval(temporizadorBloqueio);

    temporizador = null;
    temporizadorBloqueio = null;

    const connection = lockConnection;
    lockConnection = null;

    console.error(
        'Bloqueio exclusivo perdido. Worker interrompido:',
        error?.message || 'Ligação encerrada'
    );

    if (connection) {
        try {
            connection.removeListener('error', tratarErroLigacao);
            connection.removeListener('end', tratarFimLigacao);
            connection.destroy();
        } catch (erro) {
            console.error('Erro ao destruir ligação:', erro.message);
        }
    }

    if (require.main === module) {
        process.exitCode = 1;
    }

    setImmediate(() => {
        pararWorker().catch(erro => {
            console.error(
                'Erro na limpeza após perda do bloqueio:',
                erro.message
            );
            process.exitCode = 1;
        });
    });
}

function tratarErroLigacao(error) {
    perderBloqueio(error);
}

function tratarFimLigacao() {
    perderBloqueio(new Error('Ligação MySQL encerrada'));
}

async function adquirirBloqueio() {
    let connection = null;

    try {
        connection = await db.getConnection();
        lockConnection = connection;

        connection.on('error', tratarErroLigacao);
        connection.on('end', tratarFimLigacao);

        const [rows] = await connection.query(
            'SELECT GET_LOCK(?, 0) AS acquired',
            [NOME_BLOQUEIO]
        );

        if (Number(rows[0]?.acquired) !== 1) {
            lockConnection = null;
            connection.removeListener('error', tratarErroLigacao);
            connection.removeListener('end', tratarFimLigacao);
            connection.release();
            return false;
        }

        lockAdquirido = true;

        return true;
    } catch (error) {
        lockAdquirido = false;
        lockConnection = null;

        if (connection) {
            try {
                connection.removeListener('error', tratarErroLigacao);
                connection.removeListener('end', tratarFimLigacao);
                connection.destroy();
            } catch (erro) {
                console.error(
                    'Erro ao limpar ligação após falha na aquisição:',
                    erro.message
                );
            }
        }

        throw error;
    }
}

async function libertarBloqueio() {
    if (!lockConnection) {
        lockAdquirido = false;
        return;
    }

    const connection = lockConnection;
    lockConnection = null;
    lockAdquirido = false;

    if (temporizadorBloqueio) {
        clearInterval(temporizadorBloqueio);
        temporizadorBloqueio = null;
    }

    connection.removeListener('error', tratarErroLigacao);
    connection.removeListener('end', tratarFimLigacao);

    try {
        const [rows] = await connection.query(
            'SELECT RELEASE_LOCK(?) AS released',
            [NOME_BLOQUEIO]
        );

        if (Number(rows[0]?.released) !== 1) {
            throw new Error('Não foi possível confirmar a libertação do bloqueio');
        }

        connection.release();
    } catch (error) {
        try {
            connection.destroy();
        } catch (erro) {
            console.error('Erro ao destruir ligação:', erro.message);
        }

        throw error;
    }
}

async function verificarBloqueio() {
    if (!lockAdquirido || !lockConnection || encerrando) {
        return false;
    }

    try {
        const [rows] = await lockConnection.query(
            `SELECT IS_USED_LOCK(?) AS owner,
                    CONNECTION_ID() AS connectionId`,
            [NOME_BLOQUEIO]
        );

        const owner = rows[0]?.owner;
        const connectionId = rows[0]?.connectionId;

        if (
            owner == null ||
            Number(owner) !== Number(connectionId)
        ) {
            perderBloqueio(
                new Error('A sessão já não possui o bloqueio exclusivo')
            );
            return false;
        }

        return true;
    } catch (error) {
        perderBloqueio(error);
        return false;
    }
}

async function reservarEmail(id, ligacao = lockConnection) {
    if (!ligacao) return false;

    const [resultado] = await ligacao.query(
        `UPDATE email_outbox
         SET status = 'processing',
             attempts = attempts + 1,
             processing_started_at = NOW()
         WHERE id = ?
           AND attempts < ?
           AND (
               (status = 'pending' AND next_attempt_at <= NOW())
               OR
               (status = 'processing'
                AND processing_started_at <
                    DATE_SUB(NOW(), INTERVAL ? MINUTE))
           )`,
        [id, LIMITE_TENTATIVAS, TEMPO_ABANDONO_MINUTOS]
    );

    return resultado.affectedRows === 1;
}

function classificarErroEmail(error, tentativa) {
    const statusCode = Number.isInteger(error?.statusCode)
        ? error.statusCode
        : null;

    const temporario =
        error?.retryable === false
            ? false
            : (
                statusCode === null ||
                statusCode >= 500 ||
                [408, 409, 425, 429].includes(statusCode)
            );

    return {
        statusCode,
        temporario,
        estado: !temporario || tentativa >= LIMITE_TENTATIVAS
            ? 'failed'
            : 'pending'
    };
}

async function processarEmail(email) {
    if (!lockAdquirido || encerrando) return;

    const reservado = await reservarEmail(email.id);
    if (!reservado || !lockAdquirido || encerrando) return;

    const [linhas] = await lockConnection.query(
        `SELECT *
         FROM email_outbox
         WHERE id = ? AND status = 'processing'`,
        [email.id]
    );

    if (linhas.length !== 1 || !lockAdquirido || encerrando) return;

    const tarefa = linhas[0];
    const tentativa = Number(tarefa.attempts);
    let payload;

    try {
        if (tarefa.email_type !== 'order_confirmation') {
            throw new Error('Tipo de email não autorizado');
        }

        payload = typeof tarefa.payload === 'string'
            ? JSON.parse(tarefa.payload)
            : tarefa.payload;

        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new Error('Dados do email inválidos');
        }
    } catch (error) {
        if (!lockAdquirido || encerrando) return;

        const mensagem = String(error.message || 'Dados inválidos')
            .slice(0, 1000);

        const [atualizacao] = await lockConnection.query(
            `UPDATE email_outbox
             SET status = 'failed',
                 last_error = ?,
                 processing_started_at = NULL
             WHERE id = ? AND status = 'processing'`,
            [mensagem, tarefa.id]
        );

        if (atualizacao.affectedRows !== 1) {
            throw new Error('Falha ao registar email inválido');
        }

        console.error(`Email #${tarefa.id} rejeitado: ${mensagem}`);
        return;
    }

    if (!lockAdquirido || encerrando) return;

    const [inicioEnvio] = await lockConnection.query(
        `UPDATE email_outbox
         SET status = 'sending'
         WHERE id = ? AND status = 'processing'`,
        [tarefa.id]
    );

    if (inicioEnvio.affectedRows !== 1) {
        console.error(
            `Email #${tarefa.id} não enviado: não foi possível confirmar o estado sending.`
        );
        return;
    }

    if (!lockAdquirido || encerrando) {
        console.error(
            `Email #${tarefa.id} ficou em sending; revisão manual necessária.`
        );
        return;
    }

    let resultado;

    try {
        resultado = await enviarConfirmacaoEncomenda(
            tarefa.recipient,
            payload,
            `ellas-order-confirmation-${tarefa.order_id}`
        );
    } catch (error) {
        const nomeErro = String(error.name || 'ResendError');
        const mensagemOriginal = String(
            error.message || 'Erro desconhecido'
        );
        const statusCode = Number.isInteger(error.statusCode)
            ? error.statusCode
            : null;
        const detalheHTTP = statusCode === null
            ? 'sem resposta HTTP'
            : `HTTP ${statusCode}`;

        const mensagem =
            `[${nomeErro}; ${detalheHTTP}] ${mensagemOriginal}`
                .slice(0, 1000);

        if (error.retryable === false) {
            if (!lockAdquirido || encerrando) {
                console.error(
                    `Erro permanente no email #${tarefa.id}, mas sem bloqueio para atualizar a base de dados.`
                );
                return;
            }

            try {
                const [atualizacao] = await lockConnection.query(
                    `UPDATE email_outbox
                     SET status = 'failed',
                         last_error = ?,
                         processing_started_at = NULL
                     WHERE id = ? AND status = 'sending'`,
                    [mensagem, tarefa.id]
                );

                if (atualizacao.affectedRows !== 1) {
                    throw new Error('Estado do email não confirmado');
                }

                console.error(
                    `Email #${tarefa.id} rejeitado antes do pedido ao fornecedor: ${mensagem}`
                );
            } catch (erroBD) {
                console.error(
                    `Não foi possível registar a rejeição do email #${tarefa.id}. Permanece em sending:`,
                    erroBD.message
                );
            }

            return;
        }

        if (lockAdquirido && !encerrando) {
            try {
                await lockConnection.query(
                    `UPDATE email_outbox
                     SET last_error = ?
                     WHERE id = ? AND status = 'sending'`,
                    [mensagem, tarefa.id]
                );
            } catch (erroBD) {
                console.error(
                    `Não foi possível registar o erro do email #${tarefa.id}:`,
                    erroBD.message
                );
            }
        }

        console.error(
            `Resultado do email #${tarefa.id} incerto, tentativa ${tentativa}. Permanece em sending para revisão manual: ${mensagem}`
        );
        return;
    }

    if (!lockAdquirido || encerrando) {
        console.error(
            `Fornecedor aceitou o email #${tarefa.id}, mas o bloqueio foi perdido. A tarefa permanece em sending.`
        );
        return;
    }

    try {
        const [atualizacao] = await lockConnection.query(
            `UPDATE email_outbox
             SET status = 'sent',
                 sent_at = NOW(),
                 processing_started_at = NULL,
                 last_error = NULL
             WHERE id = ? AND status = 'sending'`,
            [tarefa.id]
        );

        if (atualizacao.affectedRows !== 1) {
            console.error(
                `Email #${tarefa.id} aceite pelo fornecedor, mas o estado não foi confirmado. Permanece em sending.`
            );
            return;
        }

        console.log(
            `Email da encomenda #${tarefa.order_id} enviado. ID: ${resultado.emailId}`
        );
    } catch (error) {
        console.error(
            `Email #${tarefa.id} aceite pelo fornecedor, mas a atualização da base de dados falhou. A tarefa permanece em sending:`,
            error.message
        );
    }
}
async function processarFila() {
    if (!lockAdquirido || ocupado || encerrando) {
        return;
    }

    ocupado = true;

    try {
        if (!(await verificarBloqueio())) return;

        await lockConnection.query(
            `UPDATE email_outbox
             SET status = 'failed',
                 last_error = COALESCE(
                     last_error,
                     'Limite de tentativas atingido após interrupção do processamento'
                 ),
                 processing_started_at = NULL
             WHERE status = 'processing'
               AND attempts >= ?
               AND processing_started_at <
                   DATE_SUB(NOW(), INTERVAL ? MINUTE)`,
            [LIMITE_TENTATIVAS, TEMPO_ABANDONO_MINUTOS]
        );

        const [emails] = await lockConnection.query(
            `SELECT id
             FROM email_outbox
             WHERE attempts < ?
               AND (
                   (status = 'pending' AND next_attempt_at <= NOW())
                   OR
                   (status = 'processing'
                    AND processing_started_at <
                        DATE_SUB(NOW(), INTERVAL ? MINUTE))
               )
             ORDER BY id ASC
             LIMIT ?`,
            [LIMITE_TENTATIVAS, TEMPO_ABANDONO_MINUTOS, LOTE_MAXIMO]
        );

        for (const email of emails) {
            if (encerrando || !(await verificarBloqueio())) {
                break;
            }

            await processarEmail(email);
        }
    } catch (error) {
        console.error(
            'Erro ao processar a fila de emails:',
            error.message
        );
    } finally {
        ocupado = false;
    }
}

function iniciarWorker() {
    if (inicializacaoPromise) {
        return inicializacaoPromise;
    }

    if (encerrando || encerramentoPromise) {
        return Promise.resolve(false);
    }

    inicializacaoPromise = (async () => {
        const adquirido = await adquirirBloqueio();

        if (!adquirido) {
            console.error('Já existe outra instância do worker em execução.');

            if (!encerrando) {
                await encerrarPool();
            }

            return false;
        }

        if (encerrando || !lockAdquirido) {
            return false;
        }

        console.log('Worker de emails iniciado. Bloqueio exclusivo adquirido.');

        const bloqueioValido = await verificarBloqueio();

        if (!bloqueioValido || encerrando || !lockAdquirido) {
            return false;
        }

        temporizadorBloqueio = setInterval(() => {
            verificarBloqueio();
        }, 15_000);

        if (encerrando || !lockAdquirido) {
            clearInterval(temporizadorBloqueio);
            temporizadorBloqueio = null;
            return false;
        }

        await processarFila();

        if (!lockAdquirido || encerrando) {
            return false;
        }

        temporizador = setInterval(() => {
            processarFila();
        }, INTERVALO_MS);

        return true;
    })();

    return inicializacaoPromise;
}

function pararWorker() {
    if (encerramentoPromise) {
        return encerramentoPromise;
    }

    encerrando = true;

    if (temporizador) {
        clearInterval(temporizador);
        temporizador = null;
    }

    if (temporizadorBloqueio) {
        clearInterval(temporizadorBloqueio);
        temporizadorBloqueio = null;
    }

    encerramentoPromise = (async () => {
        if (inicializacaoPromise) {
            try {
                await inicializacaoPromise;
            } catch (error) {
                console.error(
                    'Erro durante a inicialização no encerramento:',
                    error.message
                );
            }
        }

        while (ocupado) {
            await new Promise(resolve => setTimeout(resolve, 250));
        }

        try {
            await libertarBloqueio();
        } finally {
            await encerrarPool();
        }
    })();

    return encerramentoPromise;
}

if (require.main === module) {
    const tratarSinal = () => {
        pararWorker()
            .then(() => {
                if (process.exitCode == null) {
                    process.exitCode = 0;
                }
            })
            .catch(error => {
                console.error('Erro ao encerrar worker:', error.message);
                process.exitCode = 1;
            });
    };

    process.on('SIGINT', tratarSinal);
    process.on('SIGTERM', tratarSinal);

    iniciarWorker().catch(async error => {
        console.error('Não foi possível iniciar o worker:', error.message);

        try {
            await pararWorker();
        } catch (erro) {
            console.error('Erro durante a limpeza:', erro.message);
        }

        process.exitCode = 1;
    });
}

module.exports = {
    iniciarWorker,
    pararWorker,
    processarFila,
    processarEmail,
    reservarEmail,
    obterIntervaloSegundos,
    classificarErroEmail
};
