-- Ollama Cloud joins the AI providers a workspace can connect.
-- Additive only: existing provider rows and credentials are untouched.
ALTER TYPE "AiProviderName" ADD VALUE 'OLLAMA';
