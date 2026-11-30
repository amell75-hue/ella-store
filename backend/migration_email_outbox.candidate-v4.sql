ALTER TABLE email_outbox
MODIFY COLUMN status
ENUM('pending','processing','sending','sent','failed')
NOT NULL DEFAULT 'pending';

UPDATE email_outbox
SET status = 'sending',
    last_error = COALESCE(
        last_error,
        'Estado antigo processing colocado em revisão manual antes da ativação do worker v8'
    )
WHERE status = 'processing';
