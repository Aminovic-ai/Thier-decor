-- Adds per-customer password session versioning.
-- A password reset rotates this value; Worker tokens issued before the
-- rotation are rejected on every authenticated customer request.
ALTER TABLE public.customers
ADD COLUMN IF NOT EXISTS "passwordSessionVersion" text;
