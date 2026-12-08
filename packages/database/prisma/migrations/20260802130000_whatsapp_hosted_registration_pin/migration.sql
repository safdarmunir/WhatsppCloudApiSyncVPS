-- Stores the platform-generated, encrypted two-step-verification PIN used
-- by the automated Hosted Embedded Signup phone-registration step (POST
-- /{phone_number_id}/register). Both columns are nullable and unused by
-- MANUAL connections and by existing EMBEDDED_SIGNUP rows created before
-- this migration.
ALTER TABLE "whatsapp_connections"
  ADD COLUMN "encrypted_registration_pin" TEXT,
  ADD COLUMN "registration_pin_encryption_metadata" JSONB;
