ALTER TABLE public.bot_submissions ADD COLUMN submission_key text;

CREATE UNIQUE INDEX bot_submissions_bot_confirmation_key
ON public.bot_submissions (bot_id, submission_key);
