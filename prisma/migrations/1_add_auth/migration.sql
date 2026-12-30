-- Migration: adicionar userId em todos os models + whitelist de emails
-- Estratégia: adiciona as colunas como nullable, migra dados, depois torna NOT NULL

-- ── AllowedEmail (whitelist) ──────────────────────────────────────────────
CREATE TABLE "AllowedEmail" (
    "id"        TEXT NOT NULL,
    "email"     TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AllowedEmail_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AllowedEmail_email_key" ON "AllowedEmail"("email");

-- ── Adiciona userId como nullable primeiro (para permitir migração dos dados) ──

ALTER TABLE "Asset"       ADD COLUMN "userId" TEXT;
ALTER TABLE "Goal"        ADD COLUMN "userId" TEXT;
ALTER TABLE "Transaction" ADD COLUMN "userId" TEXT;
ALTER TABLE "Budget"      ADD COLUMN "userId" TEXT;

-- ── Profile: muda de id fixo "local-profile" para id cuid + userId único ──
-- Renomeia a tabela antiga, cria nova, migra dados, dropa antiga
ALTER TABLE "Profile" RENAME TO "Profile_old";

CREATE TABLE "Profile" (
    "id"        TEXT NOT NULL,
    "userId"    TEXT NOT NULL,
    "name"      TEXT NOT NULL DEFAULT 'Seu nome',
    "level"     INTEGER NOT NULL DEFAULT 1,
    "xp"        INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Profile_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Profile_userId_key" ON "Profile"("userId");

-- Migra o perfil existente (será atualizado com userId real pelo script de migração)
INSERT INTO "Profile" ("id", "userId", "name", "level", "xp", "createdAt")
SELECT
  'profile-' || CAST(EXTRACT(EPOCH FROM NOW()) AS BIGINT),
  'PENDING_MIGRATION',
  COALESCE("name", 'Usuário'),
  COALESCE("level", 1),
  COALESCE("xp", 0),
  COALESCE("createdAt", NOW())
FROM "Profile_old"
LIMIT 1;

-- Se não havia perfil, cria um vazio
INSERT INTO "Profile" ("id", "userId", "name", "level", "xp", "createdAt")
SELECT 'profile-default', 'PENDING_MIGRATION', 'Usuário', 1, 0, NOW()
WHERE NOT EXISTS (SELECT 1 FROM "Profile");

DROP TABLE "Profile_old";

-- ── Budget: remove constraint antiga de unicidade por category ──
DROP INDEX IF EXISTS "Budget_category_key";

-- ── Será feito pelo script de migração: ──
-- 1. Criar o usuário no Supabase Auth
-- 2. UPDATE todos os registros com userId = '<uuid do usuário>'
-- 3. ALTER TABLE ... ALTER COLUMN userId SET NOT NULL
-- 4. Criar índice @@unique([userId, category]) no Budget
-- 5. Inserir email do usuário na AllowedEmail
