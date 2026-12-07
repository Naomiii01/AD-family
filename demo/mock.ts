// 體驗版 data layer: same API surface as lib/supabase.ts, backed by this device's storage.
// Mirrors the database functions in supabase/migrations so the demo behaves like the real app.
import { curMonth, shiftMonth } from "@/lib/util";

export const SUPABASE_URL = "https://example.invalid";
export const QUICK_URL = "（正式版部署後才會有網址）";
export const NOTIFY_URL = "（正式版部署後才會有網址）";
export const VOICE_URL = "（正式版部署後才會有網址）";
export const NOTIFY_SHORTCUT = "";
export const MEMBER_COLS = "*";
const KEY = "adf-family-v1"; // stable: changing this key wipes real records on every device

type Row = Record<string, any>;
type DB = { families: Row[]; members: Row[]; ledger: Row[]; months: Row[]; expenses: Row[]; goals: Row[]; year_plans: Row[]; agreements: Row[]; checkins: Row[]; penalties: Row[]; advances: Row[]; incomes: Row[]; long_values: Row[]; stock_trades: Row[]; stock_transfers: Row[]; stock_brokers: Row[]; stock_prices: Row[]; pending_tx: Row[]; pending_rules: Row[]; events: Row[]; cat_budgets: Row[]; accounts: Row[]; account_log: Row[]; seq: number; uid: string | null };

let db: DB = blank();
const listeners: ((e: string, s: any) => void)[] = [];

function blank(): DB {
  return { families: [], members: [], ledger: [], months: [], expenses: [], goals: [], year_plans: [], agreements: [], checkins: [], penalties: [], advances: [], incomes: [], long_values: [], stock_trades: [], stock_transfers: [], stock_brokers: [], stock_prices: [], pending_tx: [], pending_rules: [], events: [], cat_budgets: [], accounts: [], account_log: [], seq: 1, uid: null };
}
function load(): DB {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...blank(), ...JSON.parse(raw) };
  } catch {}
  return fresh();
}
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(db)); } catch {}
}
const id = () => "x" + (db.seq++).toString(36) + Math.random().toString(36).slice(2, 6);
const now = () => new Date().toISOString();
class Fail extends Error {}
const fail = (m: string): never => { throw new Fail(m); };

// ---------- access helpers (same rules as can_access / am_parent) ----------
const meRow = () => db.members.find((m) => m.user_id === db.uid && !m.archived);
const myFam = () => meRow()?.family_id;
const amParent = () => meRow()?.role === "parent";
const mem = (mid: string) => db.members.find((m) => m.id === mid);
function canAccess(mid: string) {
  const m = mem(mid);
  if (!m) return false;
  return m.user_id === db.uid || (m.family_id === myFam() && amParent());
}
const needAccess = (mid: string) => { if (!canAccess(mid)) fail("沒有權限"); };
const needParentOf = (mid: string) => { if (!(amParent() && mem(mid)?.family_id === myFam())) fail("只有家長可以做這件事"); };
const bal = (mid: string, jar: string) => db.ledger.filter((l) => l.member_id === mid && l.jar === jar).reduce((s, l) => s + l.amount, 0);
function log(mid: string, jar: string, amount: number, note: string, month: string, kind: string, at?: string) {
  if (!amount) return;
  db.ledger.push({ id: db.seq++, family_id: mem(mid).family_id, member_id: mid, jar, amount, note: note.slice(0, 60), month, kind, created_at: at || now() });
}
const label = (mk: string) => `${mk.slice(0, 4)} 年 ${+mk.slice(5)} 月零用金`;

// ---------- functions ----------
const F: Record<string, (a: any) => any> = {
  family_roster: () => [],
  balances: ({ p_member }) => {
    needAccess(p_member);
    const ex = db.expenses.filter((e) => e.member_id === p_member && !e.voided).map((e) => e.created_at).sort();
    return { free: bal(p_member, "free"), dream: bal(p_member, "dream"), long: bal(p_member, "long"), dream_own: dreamOwn(p_member),
      dream_tiers: mem(p_member).dream_tiers || 0, last_expense: ex[ex.length - 1] || null,
      extras: Object.fromEntries(extraKeys(p_member).map((k) => [k, bal(p_member, k)])) };
  },
  plan_month_v3: (args) => F.plan_month_v2(args),
  plan_month_amt: ({ p_member, p_month, p_income, p_extra, p_extra_note, p_amounts }) => {
    needAccess(p_member);
    const keys = jarKeys(p_member);
    for (const k of Object.keys(p_amounts || {})) if (!keys.includes(k)) fail("沒有這個罐子：" + k);
    if (p_month > shiftMonth(curMonth(), 1)) fail("只能規劃本月或下個月");
    if (db.months.some((m) => m.member_id === p_member && m.month === p_month)) fail("這個月已經規劃過了");
    const open = db.months.filter((m) => m.member_id === p_member && m.status === "active" && m.month < p_month).sort((a, b) => (a.month < b.month ? -1 : 1))[0];
    if (open) fail(`${open.month.slice(0, 4)} 年 ${+open.month.slice(5)} 月還沒結算，請先完成上個月的檢討`);
    const me = mem(p_member), fam = famOf(p_member);
    let inc = me.role === "parent" && p_income != null ? Math.max(0, Math.round(p_income)) : me.allowance;
    const due = db.advances.filter((x) => x.member_id === p_member && !x.repaid && x.repay_month <= p_month);
    const adv = due.length ? { amount: due.reduce((s, x) => s + x.amount, 0) } : null;
    if (adv) { inc = Math.max(0, inc - adv.amount); due.forEach((x) => (x.repaid = true)); }
    const total = inc + (p_extra || 0);
    const a: Row = {};
    let others = 0;
    for (const k of keys) if (k !== "free") { const v = Math.round(p_amounts?.[k] || 0); if (v < 0) fail("金額不能是負數"); a[k] = v; others += v; }
    if (others > total) fail(`分配的錢（${others} 元）超過這個月的收入（${total} 元）`);
    a.free = total - others;
    const ratio: Row = Object.fromEntries(keys.map((k) => [k, total > 0 ? Math.round((a[k] * 100) / total) : 0]));
    let match = 0;
    if (me.role === "kid") {
      const min = Math.min(fam.long_min, total);
      if (a.long < min) fail(`長期罐每月至少要放 ${min} 元，現在只有 ${a.long} 元`);
      match = Math.round((a.long * fam.match_pct) / 100);
      if (fam.match_cap > 0) match = Math.min(match, fam.match_cap);
    }
    const lbl = `${p_month.slice(0, 4)} 年 ${+p_month.slice(5)} 月${me.role === "parent" ? "收入" : "零用金"}`;
    keys.forEach((j) => log(p_member, j, a[j], lbl, p_month, "allowance"));
    log(p_member, "long", match, fam.guardian + "配對投資", p_month, "match");
    a.match = match;
    a.advance = adv ? adv.amount : 0;
    db.months.push({ id: db.seq++, family_id: me.family_id, member_id: p_member, month: p_month, status: "active", income: inc,
      extra: p_extra || 0, extra_note: (p_extra_note || "").slice(0, 40), ratio, alloc: a,
      free_start: bal(p_member, "free"), review: {}, interest: 0, moved: 0, star: false, created_at: now() });
  },
  plan_month_v2: ({ p_member, p_month, p_income, p_extra, p_extra_note, p_ratio }) => {
    needAccess(p_member);
    const keys = jarKeys(p_member);
    for (const k of Object.keys(p_ratio || {})) if (!keys.includes(k)) fail("沒有這個罐子：" + k);
    const ratio: Row = {};
    let sum = 0;
    for (const k of keys) { const v = Math.round(p_ratio[k] || 0); if (v < 0 || v > 100) fail("比例要在 0 到 100% 之間"); ratio[k] = v; sum += v; }
    if (sum !== 100) fail("所有罐子的比例加起來要是 100%");
    if (p_month > shiftMonth(curMonth(), 1)) fail("只能規劃本月或下個月");
    if (db.months.some((m) => m.member_id === p_member && m.month === p_month)) fail("這個月已經規劃過了");
    const open = db.months.filter((m) => m.member_id === p_member && m.status === "active" && m.month < p_month).sort((a, b) => (a.month < b.month ? -1 : 1))[0];
    if (open) fail(`${open.month.slice(0, 4)} 年 ${+open.month.slice(5)} 月還沒結算，請先完成上個月的檢討`);
    let inc = mem(p_member).role === "parent" && p_income != null ? Math.max(0, Math.round(p_income)) : mem(p_member).allowance;
    const due = db.advances.filter((x) => x.member_id === p_member && !x.repaid && x.repay_month <= p_month);
    const adv = due.length ? { amount: due.reduce((s, x) => s + x.amount, 0) } : null;
    if (adv) { inc = Math.max(0, inc - adv.amount); due.forEach((x) => (x.repaid = true)); }
    const total = inc + (p_extra || 0);
    const a: Row = {};
    let others = 0;
    for (const k of keys) if (k !== "free") { a[k] = Math.floor((total * ratio[k]) / 100); others += a[k]; }
    a.free = total - others;
    const me = mem(p_member), fam = famOf(p_member);
    let match = 0;
    if (me.role === "kid") {
      const min = Math.min(fam.long_min, total);
      if (a.long < min) fail(`長期罐每月至少要放 ${min} 元，這樣分配只有 ${a.long} 元`);
      match = Math.round((a.long * fam.match_pct) / 100);
      if (fam.match_cap > 0) match = Math.min(match, fam.match_cap);
    }
    keys.forEach((j) => log(p_member, j, a[j], label(p_month), p_month, "allowance"));
    log(p_member, "long", match, fam.guardian + "配對投資", p_month, "match");
    a.match = match;
    a.advance = adv ? adv.amount : 0;
    db.months.push({ id: db.seq++, family_id: mem(p_member).family_id, member_id: p_member, month: p_month, status: "active", income: inc,
      extra: p_extra || 0, extra_note: (p_extra_note || "").slice(0, 40), ratio, alloc: a,
      free_start: bal(p_member, "free"), review: {}, interest: 0, moved: 0, star: false, created_at: now() });
  },
  set_extra_jars: ({ p_member, p_jars }) => {
    needAccess(p_member);
    if (!amParent()) fail("請家長幫你新增或移除罐子");
    if (!Array.isArray(p_jars) || p_jars.length > 5) fail("最多可以加 5 個罐子");
    const seen = new Set<string>();
    for (const j of p_jars) {
      if (!/^(fixed|reserve|c[1-9])$/.test(j.key || "")) fail("罐子代碼不正確");
      if (!(j.name || "").trim() || j.name.trim().length > 10) fail("罐子名稱要在 10 個字以內");
      if (seen.has(j.key)) fail("罐子重複了");
      seen.add(j.key);
    }
    for (const k of extraKeys(p_member)) if (!seen.has(k) && bal(p_member, k) !== 0) fail(`「${jarNm(p_member, k)}」還有 ${bal(p_member, k)} 元，請先把錢移到其他罐子再移除`);
    mem(p_member).extra_jars = p_jars.map((j: Row) => ({ key: j.key, name: j.name.trim(), target: Math.max(0, Math.round(j.target || 0)) }));
  },
  move_money: ({ p_member, p_from, p_to, p_amount }) => {
    needAccess(p_member);
    const keys = jarKeys(p_member);
    if (!keys.includes(p_from) || !keys.includes(p_to) || p_from === p_to) fail("請選兩個不同的罐子");
    const mm = mem(p_member);
    if (p_from === "long") fail("長期罐的錢只進不出");
    if (p_from === "dream" && mm.role === "kid" && mm.user_id === db.uid) fail(`夢想罐的錢要移出來，需要${famOf(p_member).guardian}同意，請${famOf(p_member).guardian}幫你操作`);
    if (!(p_amount > 0)) fail("請輸入金額");
    if (p_amount > bal(p_member, p_from)) fail(`「${jarNm(p_member, p_from)}」只有 ${Math.max(0, bal(p_member, p_from))} 元`);
    log(p_member, p_from, -p_amount, "移到" + jarNm(p_member, p_to), curMonth(), "move");
    log(p_member, p_to, p_amount, "從" + jarNm(p_member, p_from) + "移入", curMonth(), "move");
    if (p_from === "dream" && mm.role === "kid") { mm.dream_tiers = 0; mm.dream_reset_at = now(); }
  },
  add_expense_v2: (a) => { needAccess(a.p_member); return addExpense(a, "app"); },
  add_expense_v3: (a) => {
    needAccess(a.p_member);
    const pm = normPay(a.p_pay_method);
    const r = addExpense(a, "app");
    const e = db.expenses.find((x) => x.id === r.id)!;
    e.pay_method = pm; e.pay_detail = pm === "" || pm === "cash" ? "" : String(a.p_pay_detail || "").trim().slice(0, 20);
    return r;
  },
  set_expense_pay: ({ p_id, p_pay_method, p_pay_detail }) => {
    const e = db.expenses.find((x) => x.id === p_id && !x.voided) || fail("找不到這筆花費");
    needAccess(e.member_id);
    const pm = normPay(p_pay_method);
    if (db.months.some((m) => m.member_id === e.member_id && m.month === e.month && m.status === "closed")) fail("這個月已經結算了");
    e.pay_method = pm; e.pay_detail = pm === "" || pm === "cash" ? "" : String(p_pay_detail || "").trim().slice(0, 20);
  },
  delete_expense: ({ p_id }) => {
    const e = db.expenses.find((x) => x.id === p_id && !x.voided) || fail("找不到這筆花費");
    needAccess(e.member_id);
    if (!db.months.some((m) => m.member_id === e.member_id && m.month === e.month && m.status === "active")) fail("這個月已經結算，不能再修改");
    e.voided = true;
    log(e.member_id, e.jar || "free", e.amount, "刪除：" + e.item, e.month, "refund");
  },
  save_review: ({ p_member, p_month, p_review }) => {
    needAccess(p_member);
    const m = db.months.find((x) => x.member_id === p_member && x.month === p_month && x.status === "active") || fail("這個月不能再修改檢討");
    m.review = { best: (p_review.best || "").slice(0, 300), regret: (p_review.regret || "").slice(0, 300), next: (p_review.next || "").slice(0, 300),
      to: ["keep", "dream", "long"].includes(p_review.to) ? p_review.to : "keep" };
  },
  close_month: ({ p_member, p_month }) => {
    needAccess(p_member);
    const m = db.months.find((x) => x.member_id === p_member && x.month === p_month && x.status === "active") || fail("這個月不能結算");
    let od = 0;
    for (const k of jarKeys(p_member)) {
      if (k === "dream" || k === "long") continue;
      const b = bal(p_member, k);
      if (b >= 0) continue;
      if (mem(p_member).role !== "kid") fail(`「${jarNm(p_member, k)}」透支 ${-b} 元，請先從其他罐子補平再結算`);
      od += -b;
      log(p_member, k, -b, `透支 ${(-b).toLocaleString("en-US")} 元，下個月零用金扣回`, p_month, "overdraft");
    }
    if (od > 0) {
      const d = new Date(+p_month.slice(0, 4), +p_month.slice(5), 1);
      const nm = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      db.advances.push({ id: id(), family_id: mem(p_member).family_id, member_id: p_member, amount: od, quarter: "OD-" + p_month, repay_month: nm, repaid: false, kind: "overdraft", created_at: now() });
    }
    const to = m.review?.to || "keep";
    let left = bal(p_member, "free");
    if (left > 0 && (to === "dream" || to === "long")) { log(p_member, "free", -left, "月底轉存", p_month, "move"); log(p_member, to, left, "自由罐結餘轉入", p_month, "move"); } else left = 0;
    const rate = db.families.find((f) => f.id === mem(p_member).family_id).rate;
    const it = Math.round((bal(p_member, "long") * rate) / 100);
    log(p_member, "long", it, `家庭銀行利息 ${rate}%`, p_month, "interest");
    const me = mem(p_member), fam = famOf(p_member);
    let bonus = 0;
    if (me.role === "kid" && fam.bonus_pct > 0) {
      const tiers = Math.floor(dreamOwn(p_member) / fam.bonus_step);
      if (tiers > (me.dream_tiers || 0)) {
        bonus = (tiers - (me.dream_tiers || 0)) * Math.round((fam.bonus_step * fam.bonus_pct) / 100);
        log(p_member, "dream", bonus, `夢想加碼：存滿 ${(tiers * fam.bonus_step).toLocaleString("en-US")} 元`, p_month, "bonus");
        me.dream_tiers = tiers;
      }
    }
    const r = m.review || {};
    const weeksOk = weekProgress(p_member, p_month).ok;
    let star = weeksOk && !!(r.next || "").trim() && (!!(r.best || "").trim() || !!(r.regret || "").trim());
    const unlabeled = db.expenses.filter((e) => e.member_id === p_member && e.month === p_month && !e.voided && !e.type).length;
    if (me.role === "kid" && fam.star_needs_label && me.need_want !== false && unlabeled > 0) star = false;
    Object.assign(m, { status: "closed", interest: it, moved: left, star, closed_at: now(), alloc: { ...m.alloc, bonus, weeks_ok: weeksOk, overdraft: od } });
    return { star, interest: it, moved: left, bonus, weeks_ok: weeksOk, overdraft: od };
  },
  set_goal: ({ p_member, p_name, p_price }) => {
    needAccess(p_member);
    if (!(p_name || "").trim() || p_name.trim().length > 30) fail("夢想名稱要在 30 字以內");
    if (!(p_price > 0)) fail("請輸入正確的價格");
    const g = activeGoal(p_member);
    if (g) { Object.assign(g, { pending_name: p_name.trim(), pending_price: p_price, pending_at: now() }); return "pending"; }
    db.goals.push({ id: id(), family_id: mem(p_member).family_id, member_id: p_member, name: p_name.trim(), price: p_price, status: "active", bonus_given: false, created_at: now() });
    return "set";
  },
  apply_goal_change: ({ p_member }) => {
    needAccess(p_member);
    const g = activeGoal(p_member);
    if (!g?.pending_at) fail("沒有等待中的更換");
    const override = amParent() && meRow().id !== p_member;
    if (Date.now() - new Date(g.pending_at).getTime() < 7 * 864e5 && !override) fail("冷靜期還沒結束");
    Object.assign(g, { name: g.pending_name, price: g.pending_price, bonus_given: false, pending_name: null, pending_price: null, pending_at: null, buy_kid_at: null, buy_parent_at: null, buy_parent_by: null });
  },
  cancel_goal_change: ({ p_member }) => { needAccess(p_member); const g = activeGoal(p_member); if (g) Object.assign(g, { pending_name: null, pending_price: null, pending_at: null }); },
  buy_goal: (args) => F.approve_buy(args),
  approve_buy: ({ p_member }) => {
    needAccess(p_member);
    const g = activeGoal(p_member) || fail("還沒有設定夢想");
    if (bal(p_member, "dream") < g.price) fail("夢想罐還不夠");
    const m = mem(p_member), me = meRow();
    const doBuy = () => {
      log(p_member, "dream", -g.price, "買下：" + g.name, curMonth(), "goal");
      Object.assign(g, { status: "achieved", achieved_at: now(), pending_name: null, pending_price: null, pending_at: null });
      Object.assign(m, { dream_tiers: 0, dream_reset_at: now() });
      return "bought";
    };
    if (m.role === "parent") return doBuy();
    const f = famOf(p_member);
    if (me.id === p_member) g.buy_kid_at = now();
    else {
      if (f.approver && f.approver !== me.id) fail(`這個家的夢想購買要由 ${mem(f.approver).name} 同意`);
      Object.assign(g, { buy_parent_at: now(), buy_parent_by: me.id });
    }
    return g.buy_kid_at && g.buy_parent_at ? doBuy() : "waiting";
  },
  cancel_buy: ({ p_member }) => {
    needAccess(p_member);
    const g = activeGoal(p_member);
    if (g) Object.assign(g, { buy_kid_at: null, buy_parent_at: null, buy_parent_by: null });
  },
  set_approver: ({ p_member }) => {
    if (!amParent()) fail("只有家長可以做這件事");
    if (p_member && mem(p_member)?.role !== "parent") fail("請選一位家長");
    db.families.find((f) => f.id === myFam()).approver = p_member || null;
  },
  week_progress: ({ p_member, p_month }) => { needAccess(p_member); return weekProgress(p_member, p_month); },
  no_spend_today: ({ p_member }) => {
    needAccess(p_member);
    const day = todayTW();
    if (!db.checkins.some((c) => c.member_id === p_member && c.day === day)) db.checkins.push({ family_id: mem(p_member).family_id, member_id: p_member, day, created_at: now() });
  },
  give_penalty: ({ p_member, p_jar, p_amount, p_reason }) => {
    needParentOf(p_member);
    if (!(p_amount > 0)) fail("請輸入正確的金額");
    if (!(p_reason || "").trim()) fail("請寫下扣款原因");
    db.penalties.push({ id: id(), family_id: mem(p_member).family_id, member_id: p_member, jar: p_jar, amount: p_amount, reason: p_reason.trim().slice(0, 40), created_at: now(), refunded_at: null });
    log(p_member, p_jar, -p_amount, "扣款：" + p_reason.trim().slice(0, 40), curMonth(), "penalty");
  },
  refund_penalty: ({ p_id }) => {
    const p = db.penalties.find((x) => x.id === p_id) || fail("找不到這筆扣款");
    needParentOf(p.member_id);
    if (p.refunded_at) fail("這筆已經退還了");
    p.refunded_at = now();
    log(p.member_id, p.jar, p.amount, "退還：" + p.reason, curMonth(), "refund");
  },
  give_advance: ({ p_member, p_amount }) => {
    needParentOf(p_member);
    const m = mem(p_member);
    if (!(p_amount > 0)) fail("請輸入正確的金額");
    if (p_amount > m.allowance) fail(`預支不能超過一個月的零用金（${m.allowance} 元）`);
    const t = todayTW(); const q = `${t.slice(0, 4)}-Q${Math.ceil(+t.slice(5, 7) / 3)}`;
    if (db.advances.some((x) => x.member_id === p_member && x.quarter === q && (x.kind || "advance") === "advance")) fail("這一季已經預支過了");
    if (db.advances.some((x) => x.member_id === p_member && !x.repaid && (x.kind || "advance") === "advance")) fail("上一次預支還沒扣回");
    const nm = shiftMonth(curMonth(), 1);
    db.advances.push({ id: id(), family_id: m.family_id, member_id: p_member, amount: p_amount, quarter: q, repay_month: nm, repaid: false, kind: "advance", created_at: now() });
    log(p_member, "free", p_amount, `預支零用金（${+nm.slice(5)} 月扣回）`, curMonth(), "advance");
  },
  set_star_days: ({ p_days }) => {
    if (!amParent()) fail("只有家長可以做這件事");
    if (!(p_days >= 0 && p_days <= 7)) fail("天數要在 0 到 7 之間");
    db.families.find((f) => f.id === myFam()).star_days = p_days;
  },
  set_guardian: ({ p_label }) => {
    if (!amParent()) fail("只有家長可以做這件事");
    if (!(p_label || "").trim() || p_label.trim().length > 10) fail("稱呼要在 10 個字以內");
    db.families.find((f) => f.id === myFam()).guardian = p_label.trim();
  },
  update_family_rules: ({ p_bonus_step, p_bonus_pct, p_long_min, p_match_pct, p_match_cap }) => {
    if (!amParent()) fail("只有家長可以做這件事");
    if (!(p_bonus_step >= 100)) fail("加碼關卡至少 100 元");
    if (!(p_bonus_pct >= 0 && p_bonus_pct <= 50)) fail("加碼比例要在 0 到 50% 之間");
    if (!(p_long_min >= 0)) fail("長期罐最低金額不正確");
    if (!(p_match_pct >= 0 && p_match_pct <= 300)) fail("配對比例要在 0 到 300% 之間");
    Object.assign(db.families.find((f) => f.id === myFam()), { bonus_step: p_bonus_step, bonus_pct: p_bonus_pct, long_min: p_long_min, match_pct: p_match_pct, match_cap: Math.max(0, p_match_cap || 0) });
  },
  give_bonus: ({ p_member }) => {
    needParentOf(p_member);
    const g = activeGoal(p_member);
    if (!g || g.bonus_given) fail("目前沒有可以發放的加碼");
    if (bal(p_member, "dream") * 2 < g.price) fail("夢想還沒存到一半");
    const amt = Math.round((g.price * db.families.find((f) => f.id === g.family_id).bonus_pct) / 100);
    log(p_member, "dream", amt, "爸爸夢想加碼", curMonth(), "bonus");
    g.bonus_given = true;
    return amt;
  },
  give_reward: ({ p_member, p_jar, p_amount, p_note }) => {
    needParentOf(p_member);
    if (!jarKeys(p_member).includes(p_jar)) fail("罐子不正確");
    if (!(p_amount > 0)) fail("請輸入正確的金額");
    log(p_member, p_jar, p_amount, (p_note || "").trim() || "獎勵", curMonth(), "reward");
  },
  update_member: ({ p_id, p_name, p_role, p_allowance }) => {
    needParentOf(p_id);
    const m = mem(p_id);
    if (!(p_name || "").trim()) fail("名字要在 20 字以內");
    if (m.role === "parent" && p_role === "kid") {
      if (m.is_owner) fail("建立家庭的家長不能改成孩子");
      if (db.members.filter((x) => x.family_id === m.family_id && x.role === "parent" && !x.archived).length <= 1) fail("家裡至少要有一位家長");
    }
    Object.assign(m, { name: p_name.trim(), role: p_role, allowance: Math.max(0, p_allowance || 0) });
  },
  remove_member: ({ p_id }) => {
    needParentOf(p_id);
    if (p_id === meRow().id) fail("不能移除自己");
    if (mem(p_id).is_owner) fail("不能移除建立家庭的家長");
    Object.assign(mem(p_id), { archived: true, user_id: null });
  },
  update_family: ({ p_name, p_rate, p_bonus }) => {
    if (!amParent()) fail("只有家長可以做這件事");
    if (!(p_rate >= 0 && p_rate <= 10)) fail("月息要在 0 到 10% 之間");
    if (!(p_bonus >= 0 && p_bonus <= 50)) fail("加碼要在 0 到 50% 之間");
    Object.assign(db.families.find((f) => f.id === myFam()), { name: (p_name || "").trim() || "我們家", rate: p_rate, bonus_pct: p_bonus });
  },
  set_member_pin: ({ p_member, p_pin }) => {
    needAccess(p_member);
    if (!/^\d{4,8}$/.test(p_pin)) fail("密碼要是 4 到 8 位數字");
    if (mem(p_member).role === "parent" && p_pin.length < 6) fail("家長的密碼至少 6 位數字");
  },
  set_theme: ({ p_member, p_theme }) => { needAccess(p_member); mem(p_member).theme = p_theme; },
  set_look: ({ p_member, p_look }) => {
    needAccess(p_member);
    if (!["korean", "herbal", "industrial", "cute", "general"].includes(p_look)) fail("風格不正確");
    mem(p_member).look = p_look;
  },
  save_year_plan: ({ p_member, p_year, p_data }) => {
    needAccess(p_member);
    const y = db.year_plans.find((x) => x.member_id === p_member && x.year === p_year);
    if (y) Object.assign(y, { data: p_data, updated_at: now() });
    else db.year_plans.push({ id: db.seq++, family_id: mem(p_member).family_id, member_id: p_member, year: p_year, data: p_data, updated_at: now() });
  },
  save_agreement: ({ p_member, p_items }) => {
    needAccess(p_member);
    const a = db.agreements.find((x) => x.member_id === p_member);
    if (a) Object.assign(a, { items: p_items, kid_signed_at: null, parent_signed_at: null, parent_signer: null, updated_at: now() });
    else db.agreements.push({ id: db.seq++, family_id: mem(p_member).family_id, member_id: p_member, items: p_items, kid_signed_at: null, parent_signed_at: null, parent_signer: null, updated_at: now() });
  },
  sign_agreement: ({ p_member }) => {
    needAccess(p_member);
    const a = db.agreements.find((x) => x.member_id === p_member) || fail("還沒有約定內容");
    if (meRow().id === p_member) a.kid_signed_at = now();
    else Object.assign(a, { parent_signed_at: now(), parent_signer: meRow().id });
  },
  year_stats: ({ p_member, p_year }) => {
    needAccess(p_member);
    const y = `${p_year}-`;
    const L = db.ledger.filter((l) => l.member_id === p_member && l.month.startsWith(y));
    const E = db.expenses.filter((e) => e.member_id === p_member && !e.voided && e.month.startsWith(y));
    const sum = (a: Row[]) => a.reduce((s, x) => s + x.amount, 0);
    const I = db.incomes.filter((e) => e.member_id === p_member && !e.voided && e.month.startsWith(y));
    const icats: Row = {};
    I.forEach((e) => (icats[e.category] = (icats[e.category] || 0) + e.amount));
    const cats: Row = {};
    E.forEach((e) => (cats[e.category] = (cats[e.category] || 0) + e.amount));
    return { long_net: sum(L.filter((l) => l.jar === "long")), dream_net: sum(L.filter((l) => l.jar === "dream")), interest: sum(L.filter((l) => l.kind === "interest")),
      spent: sum(E), need: sum(E.filter((e) => e.type === "need")), want: sum(E.filter((e) => e.type === "want")), cats,
      other_income: sum(I), income_cats: icats };
  },
  add_income: ({ p_member, p_source, p_category, p_amount, p_split }) => {
    needAccess(p_member);
    const src = String(p_source || "").trim().slice(0, 40);
    if (!(p_amount > 0)) fail("請輸入正確的金額");
    if (!src) fail("請寫下收入來源");
    let sum = 0;
    for (const [k, v] of Object.entries(p_split || {}) as [string, number][]) {
      if (!jarKeys(p_member).includes(k)) fail("沒有這個罐子");
      if (v < 0) fail("金額不正確");
      sum += v;
    }
    if (sum !== p_amount) fail(`分到各罐的金額加起來要等於 ${p_amount} 元`);
    const mk = curMonth();
    const m = db.months.find((x) => x.member_id === p_member && x.month === mk);
    if (!m) fail("這個月還沒做月初規劃，先到「本月」完成規劃");
    if (m.status === "closed") fail("這個月已經結算了");
    const split = Object.fromEntries(Object.entries(p_split).filter(([, v]) => (v as number) > 0));
    const row = { id: id(), family_id: mem(p_member).family_id, member_id: p_member, month: mk, source: src, category: p_category || "其他", amount: p_amount, split, voided: false, created_at: now() };
    db.incomes.push(row);
    for (const [k, v] of Object.entries(split)) log(p_member, k, v as number, "收入：" + src, mk, "income");
    return { id: row.id };
  },
  delete_income: ({ p_id }) => {
    const r = db.incomes.find((x) => x.id === p_id && !x.voided) || fail("找不到這筆收入");
    needAccess(r.member_id);
    if (!db.months.some((m) => m.member_id === r.member_id && m.month === r.month && m.status === "active")) fail("這個月已經結算，不能再修改");
    for (const [k, v] of Object.entries(r.split) as [string, number][]) if (bal(r.member_id, k) < v) fail(`${jarNm(r.member_id, k)}的錢已經用掉了，不能刪除這筆收入`);
    r.voided = true;
    for (const [k, v] of Object.entries(r.split) as [string, number][]) log(r.member_id, k, -v, "刪除收入：" + r.source, r.month, "income_void");
  },
  set_long_value: ({ p_member, p_value }) => {
    needAccess(p_member);
    if (!(p_value >= 0) || p_value > 100000000) fail("請輸入正確的市值");
    const mk = curMonth();
    const principal = bal(p_member, "long");
    const ex = db.long_values.find((x) => x.member_id === p_member && x.month === mk);
    if (ex) Object.assign(ex, { value: p_value, principal, updated_at: now() });
    else db.long_values.push({ id: id(), family_id: mem(p_member).family_id, member_id: p_member, month: mk, value: p_value, principal, updated_at: now() });
    return { value: p_value, principal };
  },
  set_expense_type: ({ p_id, p_type }) => {
    const e = db.expenses.find((x) => x.id === p_id && !x.voided) || fail("找不到這筆花費");
    needAccess(e.member_id);
    if (!["", "need", "want"].includes(p_type || "")) fail("請選「需要」或「想要」");
    if (db.months.some((m) => m.member_id === e.member_id && m.month === e.month && m.status === "closed")) fail("這個月已經結算了");
    e.type = p_type || "";
  },
  set_simple_log: ({ p_member, p_on }) => { needAccess(p_member); mem(p_member).simple_log = p_on; },
  set_need_want: ({ p_member, p_on }) => { needAccess(p_member); mem(p_member).need_want = p_on !== false; },
  set_star_label: ({ p_on }) => {
    if (!amParent()) fail("只有家長可以設定");
    db.families.find((f) => f.id === myFam()).star_needs_label = !!p_on;
  },
  set_income_split: ({ p_id, p_split }) => {
    const r = db.incomes.find((x) => x.id === p_id && !x.voided) || fail("找不到這筆收入");
    needAccess(r.member_id);
    let sum = 0;
    for (const [k, v] of Object.entries(p_split || {}) as [string, number][]) {
      if (!jarKeys(r.member_id).includes(k)) fail("沒有這個罐子");
      if (v < 0) fail("金額不正確");
      sum += v;
    }
    if (sum !== r.amount) fail(`分到各罐的金額加起來要等於 ${r.amount} 元`);
    if (!db.months.some((m) => m.member_id === r.member_id && m.month === r.month && m.status === "active")) fail("這個月已經結算，不能再修改");
    for (const [k, v] of Object.entries(r.split) as [string, number][]) if ((k === "dream" || k === "long") && bal(r.member_id, k) < v) fail(`${jarNm(r.member_id, k)}的錢已經用掉了，不能改這筆收入`);
    const nw = Object.fromEntries(Object.entries(p_split).filter(([, v]) => (v as number) > 0));
    for (const [k, v] of Object.entries(r.split) as [string, number][]) log(r.member_id, k, -v, "收入改放其他罐：" + r.source, r.month, "income_void");
    for (const [k, v] of Object.entries(nw) as [string, number][]) log(r.member_id, k, v, "收入：" + r.source, r.month, "income");
    r.split = nw;
  },
  set_expense_jar: ({ p_id, p_jar }) => {
    const e = db.expenses.find((x) => x.id === p_id && !x.voided) || fail("找不到這筆花費");
    needAccess(e.member_id);
    const jar = p_jar || "free";
    if (jar === "dream" || jar === "long") fail("夢想罐和長期罐不能用來付一般花費");
    if (!jarKeys(e.member_id).includes(jar)) fail("沒有這個罐子");
    if (!db.months.some((m) => m.member_id === e.member_id && m.month === e.month && m.status === "active")) fail("這個月已經結算，不能再修改");
    const old = e.jar || "free";
    if (old === jar) return;
    log(e.member_id, old, e.amount, `改由${jarNm(e.member_id, jar)}支付：${e.item}`, e.month, "refund");
    log(e.member_id, jar, -e.amount, e.item, e.month, "expense");
    e.jar = jar;
  },
  pay_card_bill: ({ p_member, p_bank, p_bill, p_ids, p_jar, p_pay_method, p_pay_detail }) => {
    needAccess(p_member);
    const bank = String(p_bank || "").trim().slice(0, 12);
    if (!bank) fail("請選是哪一張卡");
    if (!(p_bill > 0)) fail("請輸入帳單金額");
    const ids: string[] = p_ids || [];
    const rows = db.expenses.filter((e) => ids.includes(e.id) && e.member_id === p_member && !e.voided && !e.card_paid);
    if (rows.length !== ids.length) fail("有幾筆刷卡找不到或已經繳過，請重新整理");
    const logged = rows.reduce((s, e) => s + e.amount, 0);
    if (logged > p_bill) fail(`勾選的刷卡（${logged}）比帳單金額（${p_bill}）多，請檢查有沒有勾到下一期的`);
    const rest = p_bill - logged;
    let r: any = null;
    if (rest > 0) r = F.add_expense_v3({ p_member, p_item: `${bank}卡費（帳單 ${p_bill}）`, p_amount: rest, p_type: "need", p_category: "卡費", p_jar: p_jar || "fixed", p_pay_method, p_pay_detail });
    else if (!db.months.some((m) => m.member_id === p_member && m.month === curMonth() && m.status === "active")) fail("這個月還沒做月初規劃");
    rows.forEach((e) => (e.card_paid = true));
    return { bill: p_bill, logged, charged: rest, left: r?.left ?? null, jar_name: r?.jar_name ?? null };
  },
  add_stock_trade: ({ p_member, p_date, p_symbol, p_name, p_side, p_shares, p_price, p_fee, p_tax, p_jar }) => {
    needAccess(p_member);
    const sym = String(p_symbol || "").trim().toUpperCase();
    const jar = p_jar || "long";
    if (!/^[0-9A-Z]{2,8}$/.test(sym)) fail("股票代號不正確");
    if (!(p_shares > 0)) fail("請輸入股數");
    if (!(p_price > 0)) fail("請輸入成交價");
    if (!p_date || p_date > todayTW()) fail("成交日不能是未來");
    if (jar === "dream") fail("夢想罐的錢不能拿來買股票");
    if (jar === "none" && p_side === "sell") fail("賣掉的錢要放回一個罐子");
    if (jar !== "none" && !jarKeys(p_member).includes(jar)) fail("沒有這個罐子");
    if (!db.months.some((m) => m.member_id === p_member && m.month === curMonth() && m.status === "active")) fail("這個月還沒做月初規劃，先到「本月」把錢放進罐子");
    const held = db.stock_trades.filter((t) => t.member_id === p_member && t.symbol === sym && !t.voided).reduce((s, t) => s + (t.side === "buy" ? t.shares : -t.shares), 0);
    if (p_side === "sell" && p_shares > held) fail(`你的 ${sym} 只有 ${held} 股，不能賣 ${p_shares} 股`);
    const name = String(p_name || "").trim().slice(0, 20) || db.stock_prices.find((p) => p.symbol === sym)?.name || "";
    const amt = p_side === "buy" ? -Math.round(p_shares * p_price + (p_fee || 0)) : Math.round(p_shares * p_price - (p_fee || 0) - (p_tax || 0));
    const row = { id: id(), family_id: mem(p_member).family_id, member_id: p_member, traded_on: p_date, symbol: sym, name, side: p_side, shares: p_shares, price: p_price,
      fee: p_fee || 0, tax: p_tax || 0, jar, voided: false, created_at: now() };
    db.stock_trades.push(row);
    if (jar !== "none") log(p_member, jar, amt, `${p_side === "buy" ? "買股票" : "賣股票"} ${sym}${name ? " " + name : ""} ${p_shares} 股`, curMonth(), "stock");
    return { id: row.id, amount: amt, left: bal(p_member, jar), jar_name: jarNm(p_member, jar) };
  },
  add_stock_broker: ({ p_member, p_name }) => {
    const n = String(p_name || "").trim().replace(/(證券|帳戶)$/, "");
    if (!n) fail("請輸入券商名稱（12 個字以內）");
    if (!db.stock_brokers.some((b) => b.member_id === p_member && b.name === n)) db.stock_brokers.push({ id: id(), member_id: p_member, name: n, created_at: new Date().toISOString() });
    return null;
  },
  set_broker_account: ({ p_member, p_name, p_account }) => {
    let b = db.stock_brokers.find((x) => x.member_id === p_member && x.name === p_name);
    if (!b) { b = { id: id(), member_id: p_member, name: p_name, created_at: new Date().toISOString() }; db.stock_brokers.push(b); }
    b.account_id = p_account || null;
    return null;
  },
  set_broker_fee: ({ p_member, p_name, p_discount, p_min, p_odd_min }) => {
    let b = db.stock_brokers.find((x) => x.member_id === p_member && x.name === p_name);
    if (!b) { b = { id: id(), member_id: p_member, name: p_name, created_at: new Date().toISOString() }; db.stock_brokers.push(b); }
    Object.assign(b, { discount: p_discount, min_fee: p_min, odd_min: p_odd_min });
    return null;
  },
  add_stock_transfer: ({ p_member, p_date, p_symbol, p_shares, p_from, p_to, p_note }) => {
    const row = { id: id(), family_id: mem(p_member).family_id, member_id: p_member, moved_on: p_date, symbol: p_symbol, name: (db.stock_trades.find((t) => t.symbol === p_symbol) || {}).name || "", shares: p_shares, from_broker: p_from, to_broker: p_to, note: p_note || "", voided: false, created_at: new Date().toISOString() };
    db.stock_transfers.push(row);
    return { id: row.id };
  },
  void_stock_transfer: ({ p_id }) => { const m = db.stock_transfers.find((x) => x.id === p_id) || fail("找不到這筆轉股"); m.voided = true; return null; },
  set_trade_broker: ({ p_id, p_broker }) => {
    const t = db.stock_trades.find((x) => x.id === p_id && !x.voided) || fail("找不到這筆交易");
    t.broker = p_broker || "";
    return null;
  },
  set_trade_note: ({ p_id, p_style, p_reason, p_stop, p_take, p_target }) => {
    const t = db.stock_trades.find((x) => x.id === p_id && !x.voided) || fail("找不到這筆交易");
    Object.assign(t, { style: p_style || "", reason: p_reason || "", stop_loss: p_stop || null, take_profit: p_take || null, target: p_target || null });
    return null;
  },
  void_stock_trade: ({ p_id }) => {
    const t = db.stock_trades.find((x) => x.id === p_id && !x.voided) || fail("找不到這筆交易");
    needAccess(t.member_id);
    if (t.side === "buy") {
      const held = db.stock_trades.filter((x) => x.member_id === t.member_id && x.symbol === t.symbol && !x.voided).reduce((s, x) => s + (x.side === "buy" ? x.shares : -x.shares), 0);
      if (held - t.shares < 0) fail("這筆買進的股票已經賣掉了，要先刪除後面的賣出");
    }
    t.voided = true;
    if (t.jar !== "none") log(t.member_id, t.jar, t.side === "buy" ? Math.round(t.shares * t.price + t.fee) : -Math.round(t.shares * t.price - t.fee - t.tax),
      `刪除：${t.side === "buy" ? "買" : "賣"} ${t.symbol} ${t.shares} 股`, curMonth(), "stock");
  },
  resolve_pending: ({ p_id, p_action, p_jar, p_item, p_category, p_remember }) => {
    const t = db.pending_tx.find((x) => x.id === p_id) || fail("找不到這筆通知");
    needAccess(t.member_id);
    if (t.status !== "pending") fail("這筆已經處理過了");
    const item = String(p_item || "").trim().slice(0, 40);
    let r: any = {};
    if (p_action === "expense") r = F.add_expense_v3({ p_member: t.member_id, p_item: item || t.bank + "轉帳", p_amount: t.amount, p_type: "", p_category: p_category || "其他", p_jar: p_jar || "free", p_pay_method: "transfer", p_pay_detail: t.bank });
    else if (p_action === "income") r = F.add_income({ p_member: t.member_id, p_source: item || t.bank + "入帳", p_category: p_category || "其他", p_amount: t.amount, p_split: { [p_jar || "free"]: t.amount } });
    t.status = ["expense", "income", "card"].includes(p_action) ? "done" : "ignored";
    if (p_remember !== false && t.bank) {
      db.pending_rules = db.pending_rules.filter((x) => !(x.member_id === t.member_id && x.bank === t.bank && x.dir === t.dir));
      db.pending_rules.push({ member_id: t.member_id, bank: t.bank, dir: t.dir, action: p_action, jar: p_jar || "", category: p_category || "", item });
    }
    return { ...r, action: p_action };
  },
  mark_cost_unknown: ({ p_id }) => {
    const t = db.stock_trades.find((x) => x.id === p_id && !x.voided) || fail("找不到這筆交易");
    needAccess(t.member_id);
    if (t.jar !== "none" || t.side !== "buy") fail("只有「以前買的」持股可以標成本不明");
    t.cost_known = false;
  },
  save_event: ({ p_id, p_member, p_day, p_time, p_title, p_note, p_amount, p_dir, p_repeat }) => {
    needAccess(p_member);
    const title = String(p_title || "").trim().slice(0, 40);
    if (!title) fail("請寫下行程名稱");
    if (!p_day) fail("請選日期");
    if (p_dir && !(p_amount > 0)) fail("預定的帳務要填金額");
    const v = { day: p_day, time: p_time || "", title, note: String(p_note || "").slice(0, 200), amount: p_dir ? p_amount : null, dir: p_dir || "", repeat: p_repeat || "none" };
    if (p_id) {
      const e = db.events.find((x) => x.id === p_id && x.member_id === p_member && !x.voided) || fail("找不到這個行程");
      Object.assign(e, v);
      return e.id;
    }
    const row = { id: id(), family_id: mem(p_member).family_id, member_id: p_member, ...v, done_months: [], voided: false, created_at: now() };
    db.events.push(row);
    return row.id;
  },
  void_event: ({ p_id }) => {
    const e = db.events.find((x) => x.id === p_id && !x.voided) || fail("找不到這個行程");
    needAccess(e.member_id);
    e.voided = true;
  },
  set_event_done: ({ p_id, p_month, p_done }) => {
    const e = db.events.find((x) => x.id === p_id && !x.voided) || fail("找不到這個行程");
    needAccess(e.member_id);
    const s = new Set<string>(e.done_months || []);
    if (p_done) s.add(p_month); else s.delete(p_month);
    e.done_months = Array.from(s);
  },
  set_record_date: ({ p_kind, p_id, p_day }) => {
    const r = (p_kind === "expense" ? db.expenses : p_kind === "income" ? db.incomes : fail("種類不正確")).find((x: Row) => x.id === p_id && !x.voided) || fail("找不到這筆紀錄");
    needAccess(r.member_id);
    if (p_day > todayTW()) fail("日期不能是未來，未來的帳務請記成預定行程");
    if (p_day.slice(0, 7) !== r.month) fail("只能改成同一個月的日期");
    if (mem(r.member_id).role === "kid" && p_day !== todayTW()) fail("小孩的記帳要在當天記");
    r.created_at = new Date(p_day + "T12:00:00+08:00").toISOString();
    if (p_kind === "expense") r.spent_on = p_day;
  },
  resolve_pending_v2: (a) => {
    const t = db.pending_tx.find((x) => x.id === a.p_id) || fail("找不到這筆通知");
    needAccess(t.member_id);
    if (a.p_amount > 0) t.amount = a.p_amount;
    else if (!t.amount && ["expense", "income"].includes(a.p_action)) fail("請填金額");
    return F.resolve_pending(a);
  },
  log_client_error: () => null,
  set_cat_budget: ({ p_member, p_category, p_amount }) => {
    needAccess(p_member);
    if (!(p_amount >= 0)) fail("金額不正確");
    const ex = db.cat_budgets.find((x) => x.member_id === p_member && x.category === p_category);
    if (ex) ex.amount = p_amount; else db.cat_budgets.push({ member_id: p_member, category: p_category, amount: p_amount });
  },
  save_account: ({ p_id, p_member, p_name, p_kind, p_balance }) => {
    needAccess(p_member);
    const name = String(p_name || "").trim().slice(0, 20);
    if (!name) fail("請寫帳戶名稱");
    const bal = p_kind === "card" ? -Math.abs(p_balance || 0) : p_balance || 0;
    if (p_id) {
      const a = db.accounts.find((x) => x.id === p_id && !x.voided) || fail("找不到這個帳戶");
      Object.assign(a, { name, kind: p_kind, balance: bal, updated_at: now() });
      return a.id;
    }
    const a = { id: id(), family_id: mem(p_member).family_id, member_id: p_member, name, kind: p_kind, balance: bal, sort: db.accounts.length, voided: false, updated_at: now(), created_at: now() };
    db.accounts.push(a);
    return a.id;
  },
  transfer_account: ({ p_from, p_to, p_amount }) => {
    if (p_from === p_to) fail("請選兩個不同的帳戶");
    if (!(p_amount > 0)) fail("請輸入金額");
    const a = db.accounts.find((x) => x.id === p_from && !x.voided) || fail("找不到帳戶");
    const b = db.accounts.find((x) => x.id === p_to && !x.voided) || fail("找不到帳戶");
    needAccess(a.member_id);
    a.balance -= p_amount; b.balance += p_amount; a.updated_at = b.updated_at = now();
  },
  void_account: ({ p_id }) => {
    const a = db.accounts.find((x) => x.id === p_id && !x.voided) || fail("找不到這個帳戶");
    needAccess(a.member_id);
    a.voided = true;
  },
  update_expense: ({ p_id, p_item, p_amount, p_category, p_jar, p_pay_method, p_pay_detail, p_type, p_day }) => {
    const e = db.expenses.find((x) => x.id === p_id && !x.voided) || fail("找不到這筆花費");
    needAccess(e.member_id);
    const jar = p_jar || "free", item = String(p_item || "").trim().slice(0, 40);
    if (!(p_amount > 0)) fail("請輸入金額");
    if (!item) fail("請寫下買了什麼");
    if (jar === "dream" || jar === "long") fail("夢想罐和長期罐不能用來付一般花費");
    if (!db.months.some((m) => m.member_id === e.member_id && m.month === e.month && m.status === "active")) fail("這個月已經結算，不能再修改");
    if (p_amount !== e.amount || jar !== (e.jar || "free")) {
      log(e.member_id, e.jar || "free", e.amount, "修改：" + e.item, e.month, "refund");
      log(e.member_id, jar, -p_amount, item, e.month, "expense");
    }
    Object.assign(e, { item, amount: p_amount, category: p_category || "其他", jar, pay_method: p_pay_method || "", pay_detail: ["", "cash"].includes(p_pay_method) ? "" : p_pay_detail || "", type: p_type || "" });
    if (p_day && p_day !== new Date(e.created_at).toLocaleDateString("en-CA", { timeZone: "Asia/Taipei" })) F.set_record_date({ p_kind: "expense", p_id, p_day });
    return { left: bal(e.member_id, jar), jar_name: jarNm(e.member_id, jar) };
  },
  update_income_v2: ({ p_id, p_source, p_category, p_amount, p_split, p_day }) => {
    const r = db.incomes.find((x) => x.id === p_id && !x.voided) || fail("找不到這筆收入");
    needAccess(r.member_id);
    const src = String(p_source || "").trim().slice(0, 40);
    if (!(p_amount > 0)) fail("請輸入正確的金額");
    if (!src) fail("請寫下收入來源");
    const sum = Object.values(p_split as Record<string, number>).reduce((a, b) => a + b, 0);
    if (sum !== p_amount) fail(`分到各罐的金額加起來要等於 ${p_amount} 元`);
    if (!db.months.some((m) => m.member_id === r.member_id && m.month === r.month && m.status === "active")) fail("這個月已經結算，不能再修改");
    const nw = Object.fromEntries(Object.entries(p_split as Record<string, number>).filter(([, v]) => v > 0));
    for (const [k, v] of Object.entries(r.split) as [string, number][]) log(r.member_id, k, -v, "修改收入：" + r.source, r.month, "income_void");
    for (const [k, v] of Object.entries(nw) as [string, number][]) log(r.member_id, k, v, "收入：" + src, r.month, "income");
    Object.assign(r, { source: src, category: p_category || "其他", amount: p_amount, split: nw });
    if (p_day && p_day !== new Date(r.created_at).toLocaleDateString("en-CA", { timeZone: "Asia/Taipei" })) F.set_record_date({ p_kind: "income", p_id, p_day });
  },
  rotate_quick_token: () => fail("體驗版不能設定 Apple 捷徑。正式版部署到 Vercel 後就能用。"),
};
const todayTW = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Taipei" });
const addDays = (iso: string, n: number) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
function weekProgress(mid: string, mk: string) {
  const need = famOf(mid).star_days ?? 4;
  const days = new Set<string>([
    ...db.expenses.filter((e) => e.member_id === mid && !e.voided).map((e) => e.spent_on),
    ...db.checkins.filter((c) => c.member_id === mid).map((c) => c.day),
  ]);
  const mStart = mk + "-01", mEnd = addDays(shiftMonth(mk, 1) + "-01", -1), today = todayTW();
  const dow = (new Date(mStart + "T00:00:00Z").getUTCDay() + 6) % 7;
  let w = addDays(mStart, -dow), ok = true;
  const weeks: Row[] = [];
  while (w <= mEnd) {
    const st = w < mStart ? mStart : w, en = addDays(w, 6) > mEnd ? mEnd : addDays(w, 6);
    const len = Math.round((new Date(en).getTime() - new Date(st).getTime()) / 864e5) + 1;
    let n = 0; for (let d = st; d <= en; d = addDays(d, 1)) if (days.has(d)) n++;
    const wneed = len >= 4 ? Math.ceil((need * len) / 7) : 0;
    weeks.push({ start: st, end: en, days: n, need: wneed, counted: len >= 4, done: n >= wneed, future: st > today });
    if (n < wneed) ok = false;
    w = addDays(w, 7);
  }
  return { ok, need, weeks, today_logged: days.has(today) };
}
const famOf = (mid: string) => db.families.find((f) => f.id === mem(mid).family_id);
function dreamOwn(mid: string) {
  const reset = mem(mid).dream_reset_at || "2000-01-01";
  return db.ledger.filter((l) => l.member_id === mid && l.jar === "dream" && ((l.amount > 0 && l.kind !== "bonus") || l.kind === "income_void") && l.created_at > reset).reduce((s, l) => s + l.amount, 0);
}
function activeGoal(mid: string) {
  return db.goals.find((g) => g.member_id === mid && g.status === "active");
}
const extraKeys = (mid: string): string[] => (mem(mid).extra_jars || []).map((j: Row) => j.key);
const jarKeys = (mid: string) => ["free", "dream", "long", ...extraKeys(mid)];
const jarNm = (mid: string, k: string) => ({ free: "自由罐", dream: "夢想罐", long: mem(mid).role === "kid" ? "長期罐" : "投資罐" } as Row)[k] || (mem(mid).extra_jars || []).find((j: Row) => j.key === k)?.name || k;
function normPay(v: any): string {
  const t = String(v ?? "").trim().toLowerCase();
  const m = ({ "": "", cash: "cash", "現金": "cash", card: "card", "信用卡": "card", epay: "epay", "電子支付": "epay", transfer: "transfer", "轉帳": "transfer", "扣款": "transfer", "自動扣款": "transfer" } as Row)[t];
  return m === undefined ? fail("支付方式不正確") : m;
}
function addExpense({ p_member, p_item, p_amount, p_type, p_category, p_jar }: any, source: string, at?: string, month?: string) {
  const mk = month || curMonth();
  const jar = p_jar || "free";
  if (!(p_amount > 0)) fail("請輸入金額");
  if (!(p_item || "").trim()) fail("請寫下買了什麼");
  if (jar === "dream") fail("夢想罐的錢要用「買下夢想」來花");
  if (jar === "long") fail("長期罐的錢只進不出");
  if (!jarKeys(p_member).includes(jar)) fail("沒有這個罐子");
  const m = db.months.find((x) => x.member_id === p_member && x.month === mk);
  if (!m) fail("這個月還沒做月初規劃，先到「本月」把零用金放進罐子");
  if (m.status === "closed") fail("這個月已經結算了");
  const free = bal(p_member, jar);
  const row = { id: id(), family_id: mem(p_member).family_id, member_id: p_member, month: mk, item: p_item.trim().slice(0, 40), amount: p_amount, type: p_type || "",
    category: p_category || "其他", source, jar, pay_method: "", pay_detail: "", voided: false, spent_on: at ? at.slice(0, 10) : todayTW(), created_at: at || now() };
  db.expenses.push(row);
  log(p_member, jar, -p_amount, row.item, mk, "expense", at);
  return { id: row.id, left: free - p_amount, jar, jar_name: jarNm(p_member, jar) };
}

// ---------- table reads with the same visibility rules as RLS ----------
function visible(table: string, r: Row) {
  if (!db.uid) return false;
  if (table === "families") return r.id === myFam();
  if (table === "members") return r.user_id === db.uid || (r.family_id === myFam() && amParent());
  if (table === "stock_prices") return true;
  return canAccess(r.member_id);
}
class Query {
  private f: ((r: Row) => boolean)[] = [];
  private o: [string, boolean][] = [];
  private n = 0;
  private mode: "" | "single" | "maybe" = "";
  constructor(private t: string) {}
  select() { return this; }
  eq(k: string, v: any) { this.f.push((r) => r[k] === v); return this; }
  gte(k: string, v: any) { this.f.push((r) => r[k] >= v); return this; }
  order(k: string, opt?: { ascending?: boolean }) { this.o.push([k, opt?.ascending !== false]); return this; }
  limit(n: number) { this.n = n; return this; }
  single() { this.mode = "single"; return this; }
  maybeSingle() { this.mode = "maybe"; return this; }
  then(res: (v: any) => any, rej?: (e: any) => any) {
    let rows = ((db as any)[this.t] as Row[]).filter((r) => visible(this.t, r) && this.f.every((fn) => fn(r)));
    for (const [k, asc] of [...this.o].reverse()) rows = [...rows].sort((a, b) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0) * (asc ? 1 : -1));
    if (this.n) rows = rows.slice(0, this.n);
    rows = JSON.parse(JSON.stringify(rows));
    const out = this.mode ? { data: rows[0] ?? null, error: this.mode === "single" && !rows[0] ? { message: "not found" } : null } : { data: rows, error: null };
    return Promise.resolve(out).then(res, rej);
  }
}

const wait = () => new Promise((r) => setTimeout(r, 120));

export const supabase = {
  from: (t: string) => new Query(t),
  rpc: async (name: string, args: any) => {
    await wait();
    const snap = JSON.stringify(db);
    try {
      const data = F[name] ? F[name](args || {}) : fail("體驗版不支援這個功能");
      save();
      return { data: data === undefined ? null : JSON.parse(JSON.stringify(data)), error: null };
    } catch (e: any) {
      db = JSON.parse(snap); // discard partial changes, like a rolled-back transaction
      return { data: null, error: { message: e instanceof Fail ? e.message : "發生錯誤" } };
    }
  },
  auth: {
    getSession: async () => ({ data: { session: db.uid ? { user: { id: db.uid } } : null } }),
    onAuthStateChange: (cb: (e: string, s: any) => void) => {
      listeners.push(cb);
      return { data: { subscription: { unsubscribe: () => listeners.splice(listeners.indexOf(cb), 1) } } };
    },
    signOut: async () => { db.uid = null; save(); listeners.forEach((l) => l("SIGNED_OUT", null)); return { error: null }; },
  },
  functions: {
    invoke: async (name: string, { body }: any) => {
      await wait();
      if (name === "stock-price") return { data: { ok: false, error: "體驗版沒有即時股價，先用成本計算" }, error: null };
      if (name !== "members") return { data: { ok: false, error: "體驗版不支援" }, error: null };
      try {
        if (!amParent()) fail("只有家長可以新增成員");
        if (!(body.name || "").trim()) fail("名字要在 20 字以內");
        if (!/^\d{4,8}$/.test(body.pin) || (body.role === "parent" && body.pin.length < 6)) fail(body.role === "parent" ? "家長的密碼至少 6 位數字" : "密碼要是 4 到 8 位數字");
        const mid = id();
        db.members.push({ id: mid, family_id: myFam(), user_id: "u-" + mid, name: body.name.trim(), role: body.role, allowance: Math.max(0, body.allowance || 0),
          color: "sky", is_owner: false, archived: false, theme: body.role === "kid" ? "morandi" : "earth", created_at: now() });
        save();
        return { data: { ok: true, member_id: mid }, error: null };
      } catch (e: any) {
        return { data: { ok: false, error: e.message }, error: null };
      }
    },
  },
};

export async function rpc<T = any>(name: string, args: Record<string, unknown> = {}): Promise<[T | null, string | null]> {
  const { data, error } = await supabase.rpc(name, args);
  return error ? [null, error.message] : [data as T, null];
}
export async function fn<T = any>(name: string, body: Record<string, unknown>): Promise<[T | null, string | null]> {
  const { data } = await supabase.functions.invoke(name, { body });
  return data?.ok === false ? [null, data.error] : [data as T, null];
}

// ---------- demo-only helpers ----------
export function demoMembers() {
  return db.members.filter((m) => !m.archived);
}
export function demoLogin(memberId: string) {
  db.uid = mem(memberId).user_id;
  save();
  listeners.forEach((l) => l("SIGNED_IN", { user: { id: db.uid } }));
}
export function demoReset() {
  db = fresh();
  save();
  listeners.forEach((l) => l("SIGNED_OUT", null));
}

/** Our family with real settings and no records. */
function fresh(): DB {
  db = blank();
  db.families.push({ id: "f1", name: "我們家", code: "AD0001", rate: 0, bonus_pct: 10, bonus_step: 5000, long_min: 500, match_pct: 100, match_cap: 0,
    guardian: "爸爸", star_days: 4, approver: "m2", created_at: now() });
  const adultJars = () => [{ key: "fixed", name: "固定支出", target: 0 }, { key: "reserve", name: "預備金", target: 0 }];
  const add = (mid: string, name: string, role: string, allowance: number, theme: string, owner = false) =>
    db.members.push({ id: mid, family_id: "f1", user_id: "u-" + mid, name, role, allowance, color: "sky", is_owner: owner, archived: false, theme,
      extra_jars: role === "parent" ? adultJars() : [], dream_tiers: 0, created_at: now() });
  add("m1", "Naomi", "parent", 0, "morandi", true);
  add("m2", "Ad", "parent", 0, "earth");
  add("m3", "Jalen", "kid", 4500, "court");
  add("m4", "Rebecca", "kid", 4000, "kpop");
  return db;
}

/** Backup / restore for the 體驗版, whose records live only in this browser. */
export function demoExport() {
  return JSON.stringify(db);
}
export function demoImport(text: string) {
  const o = JSON.parse(text);
  if (!o || !Array.isArray(o.members) || !Array.isArray(o.ledger)) throw new Error("bad");
  db = { ...blank(), ...o, uid: null };
  save();
  listeners.forEach((l) => l("SIGNED_OUT", null));
}

export function sampleSeed(): DB {
  db = blank();
  const fam = { id: "f1", name: "我們家", code: "DEMO26", rate: 0, bonus_pct: 10, bonus_step: 5000, long_min: 500, match_pct: 100, match_cap: 0, guardian: "爸爸", star_days: 4, approver: "m2", created_at: now() };
  db.families.push(fam);
  const adultJars = [{ key: "fixed", name: "固定支出", target: 0 }, { key: "reserve", name: "預備金", target: 200000 }];
  const add = (mid: string, name: string, role: string, allowance: number, theme: string, owner = false) =>
    db.members.push({ id: mid, family_id: "f1", user_id: "u-" + mid, name, role, allowance, color: "sky", is_owner: owner, archived: false, theme,
      extra_jars: role === "parent" ? adultJars.map((j) => ({ ...j })) : [], created_at: now() });
  add("m1", "Naomi", "parent", 40000, "morandi", true);
  add("m2", "Ad", "parent", 45000, "earth");
  add("m3", "Jalen", "kid", 4500, "court");
  add("m4", "Rebecca", "kid", 4000, "kpop");
  const prev = shiftMonth(curMonth(), -1), cur = curMonth();
  const as = (mid: string) => (db.uid = mem(mid).user_id);
  const d = (mk: string, day: number) => `${mk}-${String(day).padStart(2, "0")}T04:00:00.000Z`;
  const startOf = d(prev, 1);
  const seedJar = (mid: string, dream: number, long: number, reserve = 0) => {
    log(mid, "dream", dream, "之前存的", prev, "reward", startOf); log(mid, "long", long, "之前存的", prev, "reward", startOf);
    log(mid, "reserve", reserve, "之前存的", prev, "reward", startOf);
  };
  seedJar("m1", 18000, 120000, 60000); seedJar("m2", 6000, 150000, 80000); seedJar("m3", 2500, 6000); seedJar("m4", 1500, 4000);
  const goal = (mid: string, name: string, price: number) => db.goals.push({ id: id(), family_id: "f1", member_id: mid, name, price, status: "active", bonus_given: false, created_at: startOf });
  goal("m1", "全家沖繩旅行", 60000); goal("m2", "登山背包", 6800); goal("m3", "暑假籃球營＋新球鞋", 8800); goal("m4", "演唱會門票", 3800);

  const checkin = (mid: string, mk: string, upto: number, skip: (day: number) => boolean) => {
    for (let dd = 1; dd <= upto; dd++) if (!skip(dd)) db.checkins.push({ family_id: "f1", member_id: mid, day: `${mk}-${String(dd).padStart(2, "0")}`, created_at: now() });
  };
  const lastDay = +addDays(shiftMonth(prev, 1) + "-01", -1).slice(8);
  checkin("m3", prev, lastDay, (dd) => dd % 3 === 0);
  checkin("m4", prev, lastDay, (dd) => dd % 3 === 0 || (dd >= 8 && dd <= 14));
  const month = (mid: string, mk: string, r: number[], exps: [string, number, string, string, number, string?][], review?: Row) => {
    as(mid);
    const ratio: Row = { free: r[0], dream: r[1], long: r[2] };
    if (r.length > 3) { ratio.fixed = r[3]; ratio.reserve = r[4]; }
    F.plan_month_v2({ p_member: mid, p_month: mk, p_extra: 0, p_extra_note: "", p_ratio: ratio });
    const m = db.months.find((x) => x.member_id === mid && x.month === mk);
    m.created_at = d(mk, 1);
    db.ledger.filter((l) => l.member_id === mid && l.month === mk).forEach((l) => (l.created_at = d(mk, 1)));
    exps.forEach(([item, amt, type, cat, day, jar]) => addExpense({ p_member: mid, p_item: item, p_amount: amt, p_type: type, p_category: cat, p_jar: jar }, "app", d(mk, day), mk));
    if (review) {
      F.save_review({ p_member: mid, p_month: mk, p_review: review });
      F.close_month({ p_member: mid, p_month: mk });
      db.ledger.filter((l) => l.member_id === mid && l.month === mk && ["move", "interest", "bonus"].includes(l.kind)).forEach((l) => (l.created_at = d(mk, 28)));
    }
  };
  month("m3", prev, [60, 25, 15], [["珍珠奶茶", 65, "want", "飲料點心", 3], ["籃球場租借", 100, "want", "娛樂", 8], ["遊戲點數", 150, "want", "娛樂", 12], ["補習班講義", 120, "need", "文具學習", 18]],
    { best: "和同學一起租球場打球", regret: "遊戲點數一下就用完了", next: "遊戲點數一個月最多 100 元", to: "dream" });
  month("m4", prev, [60, 25, 15], [["偶像小卡", 180, "want", "娛樂", 5], ["文具", 90, "need", "文具學習", 10], ["手搖飲", 55, "want", "飲料點心", 20]],
    { best: "文具用得到", regret: "小卡買太多張", next: "小卡先列清單再買", to: "dream" });
  month("m1", prev, [20, 10, 20, 40, 10], [["房租", 12000, "need", "其他", 5, "fixed"], ["保險", 3500, "need", "其他", 10, "fixed"], ["咖啡", 450, "want", "飲料點心", 9], ["書", 380, "need", "文具學習", 15]],
    { best: "買了一本好書", regret: "", next: "和孩子一起做月底檢討", to: "long" });
  month("m2", prev, [20, 10, 20, 40, 10], [["房貸", 15000, "need", "其他", 5, "fixed"], ["登山步道交通", 300, "need", "交通", 14]], { best: "週末帶孩子去爬山", regret: "", next: "記得每週記帳", to: "long" });
  const today = +new Date().toLocaleString("en-CA", { timeZone: "Asia/Taipei", day: "2-digit" });
  checkin("m3", cur, Math.max(0, today - 1), () => false);
  month("m3", cur, [60, 25, 15], [["雞排", 85, "want", "正餐", 1], ["公車", 30, "need", "交通", Math.max(1, Math.min(today, 2))]]);
  month("m1", cur, [20, 10, 20, 40, 10], [["房租", 12000, "need", "其他", 1, "fixed"]]);

  as("m3");
  const items = (amt: string) => [
    `每月零用金 NT$ ${amt}，每月 1 日約定轉帳（若遇銀行休假，延到下一個工作日）。`,
    "每月最後一天和爸爸一起做結算和檢討，並設定下個月的罐子分配（長期罐每月最少 NT$ 500，爸爸配對同樣金額）。",
    "要買高於 NT$ 1,000 的東西，需要先和爸爸討論。",
    "夢想罐存滿後，要由自己和爸爸一起同意才能買下夢想。",
    "每人每季可以預支一次，預支後的下一個月從零用金扣除。",
    "花了錢當天記帳，每週檢視有沒有遺漏；每週至少記帳 4 天。",
    "大考成績和爸爸討論：高於＿＿分，加碼＿＿元；低於＿＿分，扣＿＿元。",
    "在學校要有學生的樣子：老師記警告扣＿＿元、記小過扣＿＿元（老師撤銷後退還）。"];
  F.save_agreement({ p_member: "m3", p_items: items("4,500") });
  as("m4");
  F.save_agreement({ p_member: "m4", p_items: items("4,000") });
  as("m3");
  F.save_year_plan({ p_member: "m3", p_year: +cur.slice(0, 4), p_data: { target_long: 15000, wishes: "新籃球鞋\n暑假籃球營", incomes: [{ name: "過年紅包", month: 2, amount: 6000 }], spends: [{ name: "暑假籃球營", month: 7, amount: 3500 }], reflection: "" } });
  db.uid = null;
  return db;
}

db = load();
