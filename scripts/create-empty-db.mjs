/**
 * Cria prisma/empty.db — um banco SQLite limpo (sem dados) com o schema
 * completo do Atlas. Esse arquivo é empacotado no instalador como seed
 * inicial para novos usuários, garantindo que nenhum dado pessoal do
 * desenvolvedor vaze para a máquina de quem instala o app.
 *
 * Executado automaticamente por `npm run electron:build` antes do empacotamento.
 */

import { execSync } from "child_process";
import { existsSync, rmSync, writeFileSync, readFileSync, mkdirSync, copyFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import os from "os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const emptyDb = join(root, "prisma", "empty.db");

// Remove versão anterior
if (existsSync(emptyDb)) rmSync(emptyDb);

// Diretório temporário SEM espaços no caminho (evita bug do Prisma CLI no Windows)
const tmpDir = join(os.homedir(), ".atlas-build-tmp");
mkdirSync(tmpDir, { recursive: true });
const schemaTmpPath = join(tmpDir, "schema.prisma");
const tmpDbPath = join(tmpDir, "empty.db");

// Remove banco temporário anterior se existir
if (existsSync(tmpDbPath)) rmSync(tmpDbPath);

// Lê schema PostgreSQL e converte para SQLite temporariamente
const originalSchema = readFileSync(join(root, "prisma", "schema.prisma"), "utf-8");
const sqliteSchema = originalSchema
  .replace(/provider\s*=\s*"postgresql"/, 'provider = "sqlite"')
  .replace(/\n\s*directUrl\s*=\s*env\("DIRECT_URL"\)/, "")
  .replace(/url\s*=\s*env\("DATABASE_URL"\)/, 'url = env("DATABASE_URL")');

writeFileSync(schemaTmpPath, sqliteSchema, "utf-8");

let success = false;
try {
  execSync(`npx prisma db push --schema="${schemaTmpPath}" --skip-generate`, {
    cwd: root,
    env: {
      ...process.env,
      DATABASE_URL: `file:${tmpDbPath}`,
      DIRECT_URL: `file:${tmpDbPath}`,
    },
    stdio: "inherit",
  });
  success = true;
} catch (err) {
  console.error("Erro ao criar empty.db:", err.message);
  process.exit(1);
} finally {
  if (success && existsSync(tmpDbPath)) {
    copyFileSync(tmpDbPath, emptyDb);
    console.log(`✔ prisma/empty.db criado em ${emptyDb}`);
  }
  // Limpa temporários
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
