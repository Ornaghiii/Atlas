import express from "express";
import cors from "cors";
import path from "path";
import fs from "fs";
import { PrismaClient } from "@prisma/client";
import { createClient } from "@supabase/supabase-js";

const app = express();
const db = new PrismaClient();

// ---------------------------------------------------------------------------
// Supabase Admin Client — usado para verificar tokens JWT e criar usuários
// ---------------------------------------------------------------------------
const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!, // service role key — nunca expor no frontend
);

// Cliente público — usado apenas para signInWithPassword (requer anon key)
const supabasePublic = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_ANON_KEY!,
);

app.use(cors({
  origin: process.env.CORS_ORIGIN ?? "*",
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
}));
app.use(express.json({ limit: "2mb" }));

const asNumber = (value: unknown) => Number(value ?? 0);

// ---------------------------------------------------------------------------
// Middleware de autenticação
// Valida o JWT do Supabase e injeta req.userId em todas as rotas protegidas.
// ---------------------------------------------------------------------------
declare global {
  namespace Express {
    interface Request {
      userId: string;
    }
  }
}

async function requireAuth(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  const token = req.headers.authorization?.replace("Bearer ", "");
  if (!token) return res.status(401).json({ error: "Token não fornecido." });

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) return res.status(401).json({ error: "Token inválido ou expirado." });

  req.userId = data.user.id;
  next();
}

// ---------------------------------------------------------------------------
// Sistema de XP (por usuário)
// ---------------------------------------------------------------------------
const XP_RULES = {
  transaction_receita: 10,
  transaction_despesa: 5,
  transaction_aporte: 20,
  transaction_resgate: 5,
  asset_created: 30,
  goal_created: 25,
} as const;

const xpForLevel = (level: number) => level * 1000;

async function grantXp(userId: string, amount: number): Promise<void> {
  const profile = await db.profile.upsert({
    where: { userId },
    create: { userId, name: "Usuário" },
    update: {},
  });

  let newXp = profile.xp + amount;
  let newLevel = profile.level;

  while (newXp >= xpForLevel(newLevel)) {
    newXp -= xpForLevel(newLevel);
    newLevel += 1;
  }

  await db.profile.update({
    where: { userId },
    data: { xp: newXp, level: newLevel },
  });
}

const route =
  (
    handler: (
      req: express.Request,
      res: express.Response,
      next: express.NextFunction,
    ) => Promise<unknown>,
  ) =>
  (req: express.Request, res: express.Response, next: express.NextFunction) => {
    void handler(req, res, next).catch(next);
  };

// ---------------------------------------------------------------------------
// Rotas públicas (sem auth)
// ---------------------------------------------------------------------------
app.get("/api/health", (_, res) => res.json({ ok: true }));

// ---------------------------------------------------------------------------
// Auth — registro e login via Supabase Auth
// ---------------------------------------------------------------------------

// Registrar novo usuário (requer email na whitelist)
app.post(
  "/api/auth/register",
  route(async (req, res) => {
    const { email, password, name } = req.body as {
      email?: string;
      password?: string;
      name?: string;
    };

    if (!email || !password || !name) {
      return res.status(400).json({ error: "Email, senha e nome são obrigatórios." });
    }

    // Verifica whitelist
    const allowed = await db.allowedEmail.findUnique({
      where: { email: email.toLowerCase().trim() },
    });
    if (!allowed) {
      return res.status(403).json({
        error: "Este email não está autorizado a criar uma conta no Atlas.",
      });
    }

    // Cria usuário no Supabase Auth
    const { data, error } = await supabase.auth.admin.createUser({
      email: email.toLowerCase().trim(),
      password,
      email_confirm: true, // confirma automaticamente — sem email de verificação
    });

    if (error) {
      if (error.message.includes("already registered")) {
        return res.status(409).json({ error: "Este email já possui uma conta." });
      }
      return res.status(400).json({ error: error.message });
    }

    const userId = data.user.id;

    // Cria o perfil do usuário no banco
    await db.profile.upsert({
      where: { userId },
      create: { userId, name: String(name).trim() },
      update: {},
    });

    res.status(201).json({ ok: true, userId });
  }),
);

// Login — retorna access_token e refresh_token
app.post(
  "/api/auth/login",
  route(async (req, res) => {
    const { email, password } = req.body as { email?: string; password?: string };
    if (!email || !password) {
      return res.status(400).json({ error: "Email e senha são obrigatórios." });
    }

    const { data, error } = await supabasePublic.auth.signInWithPassword({
      email: email.toLowerCase().trim(),
      password,
    });

    if (error) {
      console.error("[login] Supabase error:", error.message, "| email:", email, "| anon key starts with:", process.env.SUPABASE_ANON_KEY?.slice(0, 20));
      return res.status(401).json({ error: "Email ou senha incorretos." });
    }

    res.json({
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token,
      expiresAt: data.session.expires_at,
      user: {
        id: data.user.id,
        email: data.user.email,
      },
    });
  }),
);

// Renovar access token usando refresh token
app.post(
  "/api/auth/refresh",
  route(async (req, res) => {
    const { refreshToken } = req.body as { refreshToken?: string };
    if (!refreshToken) {
      return res.status(400).json({ error: "refreshToken é obrigatório." });
    }

    const { data, error } = await supabasePublic.auth.refreshSession({
      refresh_token: refreshToken,
    });

    if (error || !data.session) {
      return res.status(401).json({ error: "Refresh token inválido ou expirado." });
    }

    res.json({
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token,
      expiresAt: data.session.expires_at,
    });
  }),
);

// Dados do usuário atual
app.get("/api/auth/me", requireAuth, route(async (req, res) => {
  const profile = await db.profile.findUnique({ where: { userId: req.userId } });
  if (!profile) return res.status(404).json({ error: "Perfil não encontrado." });
  res.json(profile);
}));

// ---------------------------------------------------------------------------
// Rotas protegidas — todas exigem token válido
// ---------------------------------------------------------------------------

// ── Ativos ──────────────────────────────────────────────────────────────────
app.get(
  "/api/assets",
  requireAuth,
  route(async (req, res) =>
    res.json(
      await db.asset.findMany({
        where: { userId: req.userId },
        orderBy: { createdAt: "desc" },
      }),
    ),
  ),
);

app.post(
  "/api/assets",
  requireAuth,
  route(async (req, res) => {
    const asset = await db.asset.create({
      data: {
        userId: req.userId,
        name: String(req.body.name),
        category: String(req.body.category),
        institution: req.body.institution || null,
        value: asNumber(req.body.value),
        investedValue: asNumber(req.body.value),
        yieldRate:
          req.body.yieldRate === undefined || req.body.yieldRate === ""
            ? null
            : asNumber(req.body.yieldRate),
        liquidity: req.body.liquidity || null,
      },
    });
    void grantXp(req.userId, XP_RULES.asset_created);
    return res.status(201).json(asset);
  }),
);

app.patch(
  "/api/assets/:id",
  requireAuth,
  route(async (req, res) => {
    const asset = await db.asset.findFirst({
      where: { id: String(req.params.id), userId: req.userId },
    });
    if (!asset) return res.status(404).json({ error: "Ativo não encontrado." });

    return res.json(
      await db.asset.update({
        where: { id: asset.id },
        data: {
          ...req.body,
          userId: undefined, // nunca permite mudar o dono
          value: req.body.value === undefined ? undefined : asNumber(req.body.value),
          investedValue:
            req.body.investedValue === undefined
              ? undefined
              : asNumber(req.body.investedValue),
        },
      }),
    );
  }),
);

app.delete(
  "/api/assets/:id",
  requireAuth,
  route(async (req, res) => {
    const result = await db.asset.deleteMany({
      where: { id: String(req.params.id), userId: req.userId },
    });
    if (!result.count) return res.status(404).json({ error: "Ativo não encontrado." });
    res.status(204).end();
  }),
);

// ── Objetivos ────────────────────────────────────────────────────────────────
app.get(
  "/api/goals",
  requireAuth,
  route(async (req, res) =>
    res.json(
      await db.goal.findMany({
        where: { userId: req.userId },
        orderBy: { createdAt: "asc" },
      }),
    ),
  ),
);

app.post(
  "/api/goals",
  requireAuth,
  route(async (req, res) => {
    try {
      const goal = await db.goal.create({
        data: {
          userId: req.userId,
          name: String(req.body.name),
          description: req.body.description || null,
          category: String(req.body.category),
          priority: req.body.priority || "Média",
          target: asNumber(req.body.target),
          deadline: req.body.deadline ? new Date(req.body.deadline) : null,
          status: req.body.status || "Ativa",
          assetId: req.body.assetId || null,
        },
      });
      void grantXp(req.userId, XP_RULES.goal_created);
      return res.status(201).json(goal);
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") {
        return res.status(409).json({ error: "Esse investimento já está vinculado a outro objetivo." });
      }
      throw error;
    }
  }),
);

app.patch(
  "/api/goals/:id",
  requireAuth,
  route(async (req, res) => {
    try {
      const goal = await db.goal.findFirst({
        where: { id: String(req.params.id), userId: req.userId },
      });
      if (!goal) return res.status(404).json({ error: "Objetivo não encontrado." });

      return res.json(
        await db.goal.update({
          where: { id: goal.id },
          data: {
            ...req.body,
            userId: undefined,
            target: req.body.target === undefined ? undefined : asNumber(req.body.target),
            current: req.body.current === undefined ? undefined : asNumber(req.body.current),
            deadline: req.body.deadline ? new Date(req.body.deadline) : undefined,
          },
        }),
      );
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") {
        return res.status(409).json({ error: "Esse investimento já está vinculado a outro objetivo." });
      }
      throw error;
    }
  }),
);

app.delete(
  "/api/goals/:id",
  requireAuth,
  route(async (req, res) => {
    const result = await db.goal.deleteMany({
      where: { id: String(req.params.id), userId: req.userId },
    });
    if (!result.count) return res.status(404).json({ error: "Objetivo não encontrado." });
    res.status(204).end();
  }),
);

// ── Transações ───────────────────────────────────────────────────────────────
app.get(
  "/api/transactions",
  requireAuth,
  route(async (req, res) =>
    res.json(
      await db.transaction.findMany({
        where: { userId: req.userId },
        orderBy: { date: "desc" },
      }),
    ),
  ),
);

app.post(
  "/api/transactions",
  requireAuth,
  route(async (req, res) => {
    const userId = req.userId;
    const type = String(req.body.type);
    const category = String(req.body.category);
    const note: string | null = req.body.note || null;
    const amount = asNumber(req.body.amount);
    const baseDate: Date = req.body.date ? new Date(req.body.date) : new Date();
    const recurrent = req.body.recurrent === true || req.body.recurrent === "true";
    const totalInstallments =
      req.body.totalInstallments !== undefined
        ? Math.max(1, Math.min(60, asNumber(req.body.totalInstallments)))
        : 1;

    const xpKey = `transaction_${type.toLowerCase()}` as keyof typeof XP_RULES;

    if (totalInstallments > 1) {
      const installmentAmount = Math.round((amount / totalInstallments) * 100) / 100;
      const groupId = Math.random().toString(36).slice(2) + Date.now().toString(36);
      const created = await Promise.all(
        Array.from({ length: totalInstallments }, (_, i) => {
          const d = new Date(baseDate);
          d.setMonth(d.getMonth() + i);
          return db.transaction.create({
            data: {
              userId,
              type,
              category,
              note: note ? `${note} (${i + 1}/${totalInstallments})` : null,
              amount: installmentAmount,
              date: d,
              recurrent: false,
              installment: i + 1,
              totalInstallments,
              installmentGroup: groupId,
            },
          });
        }),
      );
      if (xpKey in XP_RULES) void grantXp(userId, XP_RULES[xpKey]);
      return res.status(201).json(created[0]);
    }

    const tx = await db.transaction.create({
      data: { userId, type, category, note, amount, date: baseDate, recurrent },
    });
    if (xpKey in XP_RULES) void grantXp(userId, XP_RULES[xpKey]);
    return res.status(201).json(tx);
  }),
);

app.patch(
  "/api/transactions/:id",
  requireAuth,
  route(async (req, res) => {
    const tx = await db.transaction.findFirst({
      where: { id: String(req.params.id), userId: req.userId },
    });
    if (!tx) return res.status(404).json({ error: "Lançamento não encontrado." });

    return res.json(
      await db.transaction.update({
        where: { id: tx.id },
        data: {
          ...req.body,
          userId: undefined,
          amount: req.body.amount === undefined ? undefined : asNumber(req.body.amount),
          date: req.body.date ? new Date(req.body.date) : undefined,
        },
      }),
    );
  }),
);

app.delete(
  "/api/transactions/:id",
  requireAuth,
  route(async (req, res) => {
    const result = await db.transaction.deleteMany({
      where: { id: String(req.params.id), userId: req.userId },
    });
    if (!result.count) return res.status(404).json({ error: "Lançamento não encontrado." });
    res.status(204).end();
  }),
);

// ── Perfil ───────────────────────────────────────────────────────────────────
app.get(
  "/api/profile",
  requireAuth,
  route(async (req, res) => {
    const profile = await db.profile.upsert({
      where: { userId: req.userId },
      create: { userId: req.userId, name: "Usuário" },
      update: {},
    });
    res.json(profile);
  }),
);

app.patch(
  "/api/profile",
  requireAuth,
  route(async (req, res) => {
    const profile = await db.profile.upsert({
      where: { userId: req.userId },
      create: { userId: req.userId, ...req.body },
      update: { name: req.body.name },
    });
    res.json(profile);
  }),
);

// ── Orçamento ─────────────────────────────────────────────────────────────────
app.get(
  "/api/budgets",
  requireAuth,
  route(async (req, res) =>
    res.json(
      await db.budget.findMany({ where: { userId: req.userId } }),
    ),
  ),
);

app.put(
  "/api/budgets/:category",
  requireAuth,
  route(async (req, res) => {
    const category = decodeURIComponent(String(req.params.category));
    const limit = asNumber(req.body.limit);
    if (!limit) return res.status(400).json({ error: "Limite inválido." });

    const budget = await db.budget.upsert({
      where: { userId_category: { userId: req.userId, category } },
      create: { userId: req.userId, category, limit },
      update: { limit },
    });
    res.json(budget);
  }),
);

app.delete(
  "/api/budgets/:category",
  requireAuth,
  route(async (req, res) => {
    const category = decodeURIComponent(String(req.params.category));
    const result = await db.budget.deleteMany({
      where: { userId: req.userId, category },
    });
    if (!result.count) return res.status(404).json({ error: "Orçamento não encontrado." });
    res.status(204).end();
  }),
);

// ── Recorrentes ───────────────────────────────────────────────────────────────
app.post(
  "/api/transactions/apply-recurrent",
  requireAuth,
  route(async (req, res) => {
    const userId = req.userId;
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59);

    const recurrents = await db.transaction.findMany({
      where: { userId, recurrent: true },
    });

    const thisMonthTxs = await db.transaction.findMany({
      where: { userId, date: { gte: monthStart, lte: monthEnd } },
    });

    const created: typeof recurrents = [];
    for (const r of recurrents) {
      const alreadyLaunched = thisMonthTxs.some(
        (t) =>
          t.category === r.category &&
          t.type === r.type &&
          t.amount === r.amount &&
          t.note === r.note,
      );
      if (!alreadyLaunched) {
        const d = new Date(now.getFullYear(), now.getMonth(), new Date(r.date).getDate());
        const newTx = await db.transaction.create({
          data: {
            userId,
            type: r.type,
            category: r.category,
            note: r.note,
            amount: r.amount,
            date: d,
            recurrent: false,
          },
        });
        created.push(newTx);
      }
    }
    res.json({ launched: created.length, items: created });
  }),
);

// ── Histórico patrimonial ─────────────────────────────────────────────────────
app.get(
  "/api/patrimony-history",
  requireAuth,
  route(async (req, res) => {
    const userId = req.userId;
    const [assets, transactions] = await Promise.all([
      db.asset.findMany({ where: { userId } }),
      db.transaction.findMany({ where: { userId }, orderBy: { date: "asc" } }),
    ]);

    const currentTotal = assets.reduce((s, a) => s + a.value, 0);
    const now = new Date();

    const months: { year: number; month: number; label: string }[] = [];
    for (let i = 4; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const label = d.toLocaleDateString("pt-BR", { month: "long" });
      months.push({
        year: d.getFullYear(),
        month: d.getMonth(),
        label: label.charAt(0).toUpperCase() + label.slice(1),
      });
    }

    const netByMonth: Record<string, number> = {};
    for (const t of transactions) {
      const d = new Date(t.date);
      const key = `${d.getFullYear()}-${d.getMonth()}`;
      const sign = t.type === "Receita" ? 1 : t.type === "Despesa" ? -1 : 0;
      netByMonth[key] = (netByMonth[key] ?? 0) + t.amount * sign;
    }

    const data: number[] = new Array(5).fill(0);
    data[4] = currentTotal;
    for (let i = 3; i >= 0; i--) {
      const m = months[i];
      const key = `${m.year}-${m.month}`;
      if (!(key in netByMonth)) {
        data[i] = 0;
      } else {
        data[i] = Math.max(0, data[i + 1] - netByMonth[key]);
      }
    }

    res.json({
      labels: months.map((m) => m.label),
      data: data.map((v) => Math.round(v * 100) / 100),
    });
  }),
);

// ── Summary ───────────────────────────────────────────────────────────────────
app.get(
  "/api/summary",
  requireAuth,
  route(async (req, res) => {
    const userId = req.userId;
    const [assets, transactions, goals] = await Promise.all([
      db.asset.findMany({ where: { userId } }),
      db.transaction.findMany({ where: { userId } }),
      db.goal.findMany({ where: { userId } }),
    ]);

    type TxItem = (typeof transactions)[number];
    type AssetItem = (typeof assets)[number];

    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const month = transactions.filter(
      (t: TxItem) => t.date >= monthStart && t.date <= now,
    );

    const sum = (items: TxItem[]) =>
      items.reduce((total: number, item: TxItem) => total + item.amount, 0);
    const sumAssets = (items: AssetItem[]) =>
      items.reduce((total: number, item: AssetItem) => total + item.value, 0);

    const income = sum(month.filter((t: TxItem) => t.type === "Receita"));
    const expenses = sum(month.filter((t: TxItem) => t.type === "Despesa"));
    const invested = sumAssets(assets.filter((a: AssetItem) => !["Conta", "Dinheiro"].includes(a.category)));
    const cash = sumAssets(assets.filter((a: AssetItem) => ["Conta", "Dinheiro"].includes(a.category)));
    const total = sumAssets(assets);

    res.json({
      total,
      invested,
      cash,
      monthlyIncome: income,
      monthlyExpenses: expenses,
      monthlySavings: income - expenses,
      savingsRate: income ? ((income - expenses) / income) * 100 : 0,
      totalReceived: sum(transactions.filter((t: TxItem) => t.type === "Receita")),
      totalSpent: sum(transactions.filter((t: TxItem) => t.type === "Despesa")),
      totalContributed: sum(transactions.filter((t: TxItem) => t.type === "Aporte")),
      goals,
    });
  }),
);

// ── Backup e Restore ─────────────────────────────────────────────────────────
app.get(
  "/api/backup",
  requireAuth,
  route(async (req, res) => {
    const userId = req.userId;
    res.json({
      version: 1,
      exportedAt: new Date().toISOString(),
      assets: await db.asset.findMany({ where: { userId } }),
      goals: await db.goal.findMany({ where: { userId } }),
      transactions: await db.transaction.findMany({ where: { userId } }),
      profile: await db.profile.findUnique({ where: { userId } }),
    });
  }),
);

app.post(
  "/api/restore",
  requireAuth,
  route(async (req, res) => {
    const userId = req.userId;
    const backup = req.body as {
      version?: number;
      assets?: any[];
      goals?: any[];
      transactions?: any[];
      profile?: any;
    };

    if (
      backup.version !== 1 ||
      !Array.isArray(backup.assets) ||
      !Array.isArray(backup.goals) ||
      !Array.isArray(backup.transactions)
    ) {
      return res.status(400).json({ error: "Arquivo de backup inválido." });
    }

    // Desestrutura após validação — TypeScript já sabe que são arrays aqui
    const assets = backup.assets as any[];
    const goals = backup.goals as any[];
    const transactions = backup.transactions as any[];

    await db.$transaction(async (tx) => {
      // Remove apenas os dados do usuário autenticado
      await tx.transaction.deleteMany({ where: { userId } });
      await tx.goal.deleteMany({ where: { userId } });
      await tx.asset.deleteMany({ where: { userId } });

      if (assets.length)
        await tx.asset.createMany({
          data: assets.map((a) => ({
            id: String(a.id),
            userId,
            name: String(a.name),
            category: String(a.category),
            institution: a.institution || null,
            value: asNumber(a.value),
            investedValue: asNumber(a.investedValue ?? a.value),
            yieldRate: a.yieldRate == null ? null : asNumber(a.yieldRate),
            liquidity: a.liquidity || null,
            createdAt: a.createdAt ? new Date(a.createdAt) : new Date(),
            updatedAt: a.updatedAt ? new Date(a.updatedAt) : new Date(),
          })),
        });

      if (goals.length)
        await tx.goal.createMany({
          data: goals.map((g) => ({
            id: String(g.id),
            userId,
            name: String(g.name),
            description: g.description || null,
            category: String(g.category),
            priority: g.priority || "Média",
            target: asNumber(g.target),
            current: asNumber(g.current),
            deadline: g.deadline ? new Date(g.deadline) : null,
            status: g.status || "Ativa",
            assetId: g.assetId || null,
            createdAt: g.createdAt ? new Date(g.createdAt) : new Date(),
          })),
        });

      if (transactions.length)
        await tx.transaction.createMany({
          data: transactions.map((t) => ({
            id: String(t.id),
            userId,
            type: String(t.type),
            category: String(t.category),
            amount: asNumber(t.amount),
            note: t.note || null,
            date: t.date ? new Date(t.date) : new Date(),
            recurrent: t.recurrent === true || t.recurrent === 1 || false,
            installment: t.installment ?? null,
            totalInstallments: t.totalInstallments ?? null,
            installmentGroup: t.installmentGroup || null,
            createdAt: t.createdAt ? new Date(t.createdAt) : new Date(),
          })),
        });

      if (backup.profile) {
        await tx.profile.upsert({
          where: { userId },
          create: {
            userId,
            name: String(backup.profile.name || "Usuário"),
            level: Number(backup.profile.level || 1),
            xp: Number(backup.profile.xp || 0),
          },
          update: {
            name: String(backup.profile.name || "Usuário"),
            level: Number(backup.profile.level || 1),
            xp: Number(backup.profile.xp || 0),
          },
        });
      }
    });

    res.json({ ok: true });
  }),
);

// ---------------------------------------------------------------------------
// Inicialização do servidor
// ---------------------------------------------------------------------------
const distCandidates = [
  path.join(__dirname, "..", "..", "dist"),
  path.join(process.cwd(), "dist"),
];
const distPath = distCandidates.find((candidate) =>
  fs.existsSync(path.join(candidate, "index.html")),
);
if (distPath) {
  app.use(express.static(distPath));
  app.get(/^(?!\/api).*/, (_req, res) =>
    res.sendFile(path.join(distPath, "index.html")),
  );
}

app.use(
  (
    error: Error,
    _: express.Request,
    res: express.Response,
    __: express.NextFunction,
  ) => {
    console.error(error);
    res.status(400).json({ error: "Não foi possível concluir esta operação." });
  },
);

const PORT = Number(process.env.PORT) || 3333;
const server = app.listen(PORT, () =>
  console.log(`Atlas API rodando na porta ${PORT}`),
);
server.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") {
    console.error(`A porta ${PORT} já está em uso.`);
    process.exit(1);
  }
  throw error;
});
