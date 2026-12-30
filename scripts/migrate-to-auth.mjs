/**
 * Script de migração para autenticação multi-usuário.
 *
 * O que faz:
 * 1. Cria o usuário no Supabase Auth com email + senha fornecidos
 * 2. Associa todos os dados existentes no banco ao userId criado
 * 3. Finaliza as colunas userId como NOT NULL
 * 4. Adiciona o email na whitelist (AllowedEmail)
 * 5. Cria constraint única de [userId, category] no Budget
 *
 * Uso:
 *   node scripts/migrate-to-auth.mjs
 *
 * Variáveis de ambiente necessárias (.env):
 *   SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY
 *   DATABASE_URL / DIRECT_URL
 *   MIGRATE_EMAIL    — seu email
 *   MIGRATE_PASSWORD — senha que quer usar
 *   MIGRATE_NAME     — seu nome no Atlas
 */

import { createClient } from "@supabase/supabase-js";
import { PrismaClient } from "@prisma/client";
import dotenv from "dotenv";

dotenv.config();

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
);
const db = new PrismaClient();

async function run() {
  const email = process.env.MIGRATE_EMAIL;
  const password = process.env.MIGRATE_PASSWORD;
  const name = process.env.MIGRATE_NAME || "Ornaghi";

  if (!email || !password) {
    console.error("❌ Defina MIGRATE_EMAIL e MIGRATE_PASSWORD no .env");
    process.exit(1);
  }

  console.log(`\n🔐 Criando usuário no Supabase Auth: ${email}`);

  // 1. Cria o usuário no Supabase Auth
  const { data, error } = await supabase.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });

  if (error) {
    if (error.message.includes("already registered")) {
      console.log("⚠️  Usuário já existe no Supabase Auth. Buscando userId...");
      const { data: users } = await supabase.auth.admin.listUsers();
      const existing = users?.users?.find(u => u.email === email);
      if (!existing) {
        console.error("❌ Não foi possível encontrar o usuário existente.");
        process.exit(1);
      }
      await migrateData(existing.id, email, name);
    } else {
      console.error("❌ Erro ao criar usuário:", error.message);
      process.exit(1);
    }
    return;
  }

  await migrateData(data.user.id, email, name);
}

async function migrateData(userId, email, name) {
  console.log(`\n✅ userId: ${userId}`);
  console.log("\n📦 Associando dados existentes ao usuário...");

  // 2. Atualiza todos os registros com userId
  const [assets, goals, transactions, budgets] = await Promise.all([
    db.$executeRawUnsafe(`UPDATE "Asset" SET "userId" = '${userId}' WHERE "userId" IS NULL`),
    db.$executeRawUnsafe(`UPDATE "Goal" SET "userId" = '${userId}' WHERE "userId" IS NULL`),
    db.$executeRawUnsafe(`UPDATE "Transaction" SET "userId" = '${userId}' WHERE "userId" IS NULL`),
    db.$executeRawUnsafe(`UPDATE "Budget" SET "userId" = '${userId}' WHERE "userId" IS NULL`),
  ]);

  console.log(`  ✓ Ativos: ${assets} registros`);
  console.log(`  ✓ Objetivos: ${goals} registros`);
  console.log(`  ✓ Transações: ${transactions} registros`);
  console.log(`  ✓ Orçamentos: ${budgets} registros`);

  // 3. Atualiza o perfil PENDING_MIGRATION
  await db.$executeRawUnsafe(
    `UPDATE "Profile" SET "userId" = '${userId}', "name" = '${name}' WHERE "userId" = 'PENDING_MIGRATION'`
  );
  console.log(`  ✓ Perfil atualizado`);

  // 4. Torna as colunas NOT NULL
  console.log("\n🔒 Finalizando constraints...");
  await db.$executeRawUnsafe(`ALTER TABLE "Asset" ALTER COLUMN "userId" SET NOT NULL`);
  await db.$executeRawUnsafe(`ALTER TABLE "Goal" ALTER COLUMN "userId" SET NOT NULL`);
  await db.$executeRawUnsafe(`ALTER TABLE "Transaction" ALTER COLUMN "userId" SET NOT NULL`);
  await db.$executeRawUnsafe(`ALTER TABLE "Budget" ALTER COLUMN "userId" SET NOT NULL`);

  // 5. Cria índice único [userId, category] no Budget
  await db.$executeRawUnsafe(
    `CREATE UNIQUE INDEX IF NOT EXISTS "Budget_userId_category_key" ON "Budget"("userId", "category")`
  );

  // 6. Adiciona email na whitelist
  await db.allowedEmail.upsert({
    where: { email },
    create: { email },
    update: {},
  });
  console.log(`  ✓ Email adicionado à whitelist: ${email}`);

  console.log("\n🎉 Migração concluída com sucesso!");
  console.log(`\n📋 Próximos passos:`);
  console.log(`  1. Adicione no Railway: SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY`);
  console.log(`  2. Faça git commit e push`);
  console.log(`  3. Use o endpoint POST /api/auth/login para obter o token`);

  await db.$disconnect();
}

run().catch(async (e) => {
  console.error(e);
  await db.$disconnect();
  process.exit(1);
});
