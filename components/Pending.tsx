"use client";
import { useCallback, useEffect, useId, useState } from "react";
import type { App } from "./Shell";
import { supabase, rpc } from "@/lib/supabase";
import { fmt, shortDate, catsFor, INCOME_CATS, jarList, spendable } from "@/lib/util";
import { CardBill } from "./CardBill";
import { useAccounts } from "./Assets";

type Tx = { id: string; dir: "out" | "in"; amount: number; bank: string; note: string; created_at: string };
type Rule = { bank: string; dir: string; action: string; jar: string; category: string; item: string };

// Every mounted card shares one refresh signal, and only the first one on screen draws itself,
// so a resolved item can never linger in a second copy of the card.
const bus = typeof window !== "undefined" ? new EventTarget() : null;
const shown: string[] = [];

/** Bank transfers and deposits caught from notifications, waiting for the person to say what they were. */
export function usePending(memberId: string) {
  const [list, setList] = useState<Tx[]>([]);
  const [rules, setRules] = useState<Rule[]>([]);
  const load = useCallback(async () => {
    const [{ data: tx }, { data: rl }] = await Promise.all([
      supabase.from("pending_tx").select("id,dir,amount,bank,note,created_at").eq("member_id", memberId).eq("status", "pending").order("created_at", { ascending: true }),
      supabase.from("pending_rules").select("bank,dir,action,jar,category,item").eq("member_id", memberId),
    ]);
    setList((tx as Tx[]) || []);
    setRules((rl as Rule[]) || []);
  }, [memberId]);
  useEffect(() => {
    load();
    const on = () => load();
    bus?.addEventListener("pending", on);
    return () => bus?.removeEventListener("pending", on);
  }, [load]);
  const reload = useCallback(async () => { bus?.dispatchEvent(new Event("pending")); }, []);
  return { list, rules, reload };
}

/** Same matching as the database: 中信 = 中國信託, 國泰 = 國泰世華, 銀行 / 信用卡 / spaces ignored. */
const norm = (t: string) => t.toLowerCase().replace(/\s|銀行|信用卡/g, "").replace("中信", "中國信託").replace("國泰世華", "國泰");

/** A transfer out of one bank and a deposit of the same amount into another within a day: moving her own money. */
function pairsOf(list: Tx[], skip: Set<string>) {
  const used = new Set<string>(), pairs: [Tx, Tx][] = [];
  for (const o of list) {
    if (o.dir !== "out" || !o.amount || used.has(o.id)) continue;
    const i = list.find((x) => x.dir === "in" && x.amount === o.amount && !used.has(x.id) && norm(x.bank) !== norm(o.bank)
      && Math.abs(Date.parse(x.created_at) - Date.parse(o.created_at)) < 864e5 && !skip.has(`${o.id}|${x.id}`));
    if (i) { used.add(o.id); used.add(i.id); pairs.push([o, i]); }
  }
  return { pairs, used };
}

export function PendingCard({ app }: { app: App }) {
  const { sel } = app;
  const p = usePending(sel.id);
  const [open, setOpen] = useState<string | null>(null);
  const [skip, setSkip] = useState<Set<string>>(new Set());
  const { pairs, used } = pairsOf(p.list, skip);
  const me = useId();
  const [first, setFirst] = useState(false);
  useEffect(() => {
    shown.push(me);
    const check = () => setFirst(shown[0] === me);
    check();
    bus?.addEventListener("owner", check);
    return () => { shown.splice(shown.indexOf(me), 1); bus?.removeEventListener("owner", check); bus?.dispatchEvent(new Event("owner")); };
  }, [me]);
  if (!first || !p.list.length) return null;
  return (
    <section className="card pending">
      <div className="card-h"><h3>待確認 {p.list.length} 筆</h3><span className="small muted">從銀行通知抓到的</span></div>
      <p className="note">轉帳和入帳的通知沒寫錢去哪、從哪來，請告訴 App 這筆要怎麼記。選過的方式會記住，下次同一家銀行會先幫你選好。</p>
      <div className="list">
        {pairs.map(([o, i]) => (
          <PairRow key={o.id + i.id} app={app} out={o} inn={i} onDone={() => p.reload()} onNo={() => setSkip(new Set([...skip, `${o.id}|${i.id}`]))} />
        ))}
        {p.list.filter((t) => !used.has(t.id)).map((t) => (
          <PendingRow key={t.id} app={app} tx={t} rule={p.rules.find((r) => r.bank === t.bank && r.dir === t.dir)}
            open={open === t.id} onOpen={() => setOpen(open === t.id ? null : t.id)} onDone={() => { setOpen(null); p.reload(); }} />
        ))}
      </div>
    </section>
  );
}

/** One tap for 「從國泰轉到中信」: closes both notices (no jar money moves) and moves the money in 我的資產. */
function PairRow({ app, out, inn, onDone, onNo }: { app: App; out: Tx; inn: Tx; onDone: () => void; onNo: () => void }) {
  const { sel, toast } = app;
  const acc = useAccounts(sel.id);
  const [busy, setBusy] = useState(false);
  const find = (bank: string) => acc.list.find((a) => a.kind !== "card" && (norm(a.name).includes(norm(bank)) || norm(bank).includes(norm(a.name))));
  const from = find(out.bank), to = find(inn.bank);
  async function yes() {
    setBusy(true);
    for (const t of [out, inn]) {
      const [, e] = await rpc("resolve_pending_v2", { p_id: t.id, p_action: "ignore", p_jar: "free", p_item: "", p_category: "", p_remember: false, p_amount: null });
      if (e) { setBusy(false); return toast(e); }
    }
    if (from && to) {
      const [, e] = await rpc("transfer_account", { p_from: from.id, p_to: to.id, p_amount: out.amount, p_note: `${out.bank}→${inn.bank}` });
      if (e) toast(`通知關掉了，但資產沒更新：${e}`);
    }
    setBusy(false);
    toast(from && to ? `記成互轉：${from.name} → ${to.name} ${fmt(out.amount)}` : "兩筆都關掉了（自己帳戶互轉不用記）");
    onDone();
  }
  return (
    <div className="pend-row pend-pair">
      <div className="pend-head as-div">
        <span className="tag">互轉</span>
        <span className="t">{out.bank} → {inn.bank}<br /><span className="d">{shortDate(out.created_at)} · 轉出和入帳金額一樣</span></span>
        <b className="num">{fmt(out.amount)}</b>
      </div>
      <p className="note">看起來是把自己的錢從{out.bank}搬到{inn.bank}，不是花掉也不是收入，罐子不用動。{from && to ? `我的資產會從「${from.name}」轉到「${to.name}」。` : ""}</p>
      <div className="pend-quick">
        <button className="btn sm primary" disabled={busy} onClick={yes}>是，自己帳戶互轉</button>
        <button className="btn sm ghost" disabled={busy} onClick={onNo}>不是，分開記</button>
      </div>
    </div>
  );
}

function PendingRow({ app, tx, rule, open, onOpen, onDone }: { app: App; tx: Tx; rule?: Rule; open: boolean; onOpen: () => void; onDone: () => void }) {
  const { sel, toast, data } = app;
  const isOut = tx.dir === "out";
  const def = rule?.action || (isOut ? "expense" : "income");
  const [action, setAction] = useState(def);
  const [jar, setJar] = useState(rule?.jar || "free");
  const [cat, setCat] = useState(rule?.category || (isOut ? "其他" : "兼職"));
  const [item, setItem] = useState(rule?.item || "");
  const [busy, setBusy] = useState(false);
  const noAmt = !tx.amount;
  const [amt, setAmt] = useState("");
  const amount = noAmt ? Math.round(+amt) || 0 : tx.amount;
  const [maybe, setMaybe] = useState<string>("");
  const acc = useAccounts(sel.id);
  const here = acc.list.find((a) => a.kind !== "card" && (norm(a.name).includes(norm(tx.bank)) || norm(tx.bank).includes(norm(a.name))));
  const others = acc.list.filter((a) => a.kind !== "card" && a.id !== here?.id);
  const [other, setOther] = useState("");

  async function moveIt() {
    if (!here || !other) return;
    setBusy(true);
    const [, e] = await rpc("resolve_pending_v2", { p_id: tx.id, p_action: "ignore", p_jar: "free", p_item: "", p_category: "", p_remember: false, p_amount: noAmt ? amount : null });
    if (e) { setBusy(false); return toast(e); }
    const [from, to] = isOut ? [here.id, other] : [other, here.id];
    const [, e2] = await rpc("transfer_account", { p_from: from, p_to: to, p_amount: amount, p_note: isOut ? `轉出 ${tx.bank}` : `轉入 ${tx.bank}` });
    setBusy(false);
    if (e2) toast(`通知關掉了，但資產沒更新：${e2}`);
    else toast(`記成互轉 ${fmt(amount)}`);
    onDone();
  }

  // Already logged by hand? Look for the same amount within two days either side.
  useEffect(() => {
    if (!open || noAmt) return;
    const t = Date.parse(tx.created_at), from = new Date(t - 2 * 864e5).toISOString();
    const q = isOut
      ? supabase.from("expenses").select("item,amount,created_at").eq("member_id", sel.id).eq("voided", false).eq("amount", tx.amount).gte("created_at", from)
      : supabase.from("incomes").select("source,amount,created_at").eq("member_id", sel.id).eq("amount", tx.amount).gte("created_at", from);
    q.then(({ data: rows }: any) => {
      const r = (rows || []).find((x: any) => Math.abs(Date.parse(x.created_at) - t) < 2 * 864e5);
      setMaybe(r ? `${shortDate(r.created_at)} 已經有一筆「${r.item || r.source}」${fmt(r.amount)}，可能就是這筆` : "");
    });
  }, [open, tx, sel.id, isOut]);

  const jars = isOut ? spendable(sel) : jarList(sel).filter((j) => j.key !== "long" || sel.role !== "kid");
  const cats = isOut ? catsFor(jar, sel) : INCOME_CATS[sel.role === "kid" ? "kid" : "adult"];
  const acts: [string, string][] = isOut
    ? [["expense", "記成支出"], ["card", "繳卡費"], ["move", "轉到自己帳戶"], ["stock", "買股票"], ["ignore", "不用記"]]
    : [["income", "記成收入"], ["move", "自己帳戶轉來"], ["stock", "賣股票"], ["ignore", "不用記"]];
  const hint: Record<string, string> = {
    card: "下面勾掉已經逐筆記過的刷卡，只扣沒記過的部分。",
    stock: "股票的錢在「罐子 → 股票帳」記交易，這筆通知直接關掉，不會重複記。",
    move: isOut ? "錢沒花掉，只是搬到自己另一個帳戶：罐子不動，我的資產會從這家轉到你選的帳戶。" : "錢不是收入，是從自己另一個帳戶搬過來：罐子不動，我的資產會從你選的帳戶轉到這家。",
    ignore: "已經記過的、薪水（月初規劃已算）選這個。罐子和我的資產都不會動；自己帳戶互轉請選「" + (isOut ? "轉到自己帳戶" : "自己帳戶轉來") + "」，資產才會跟著變。",
  };

  // A one-tap 不用記 is a one-off: it closes the item without replacing the remembered choice for this bank.
  async function resolve(a: string, remember = true) {
    setBusy(true);
    const [, e] = await rpc("resolve_pending_v2", { p_id: tx.id, p_action: a, p_jar: jar, p_item: item, p_category: cat, p_remember: remember, p_amount: noAmt ? amount : null });
    setBusy(false);
    if (e) return toast(e);
    toast(a === "expense" ? "記成支出了" : a === "income" ? "記成收入了" : a === "card" ? "卡費繳好了" : "已關掉這筆");
    await data.reload();
    onDone();
  }

  return (
    <div className="pend-row">
      <button className="pend-head" onClick={onOpen} aria-expanded={open}>
        <span className={`tag ${isOut ? "want" : "income"}`}>{isOut ? "轉出" : "入帳"}</span>
        <span className="t">{tx.bank}<br /><span className="d">{tx.note} · {shortDate(tx.created_at)}</span></span>
        {noAmt ? <b className="small" style={{ color: "var(--warn)" }}>金額待填</b>
          : <b className="num" style={{ color: isOut ? "var(--warn)" : "var(--long)" }}>{isOut ? "−" : "+"}{fmt(tx.amount)}</b>}
      </button>
      {!open && rule && (
        <div className="pend-quick">
          <span className="note">上次：{acts.find(([k]) => k === rule.action)?.[1]}{rule.jar && ["expense", "income"].includes(rule.action) ? ` · ${jars.find((j) => j.key === rule.jar)?.name || rule.jar}` : ""}{rule.item ? ` · ${rule.item}` : ""}</span>
          {rule.action !== "card" && (!noAmt || !["expense", "income"].includes(rule.action)) && <button className="btn sm primary" disabled={busy} onClick={() => resolve(rule.action)}>照上次</button>}
          <button className="btn sm" onClick={onOpen}>改</button>
          {rule.action !== "ignore" && <button className="btn sm ghost" disabled={busy} onClick={() => resolve("ignore", false)}>不用記</button>}
        </div>
      )}
      {!open && !rule && (
        <div className="pend-quick">
          <button className="btn sm primary" onClick={onOpen}>確認怎麼記</button>
          <button className="btn sm ghost" disabled={busy} onClick={() => resolve("ignore", false)}>不用記</button>
        </div>
      )}
      {open && (
        <div className="income-form">
          {noAmt && (
            <label className="f">{tx.bank}的通知沒寫金額，請打開{tx.bank} App 查一下再填<input id={`pd-amt-${tx.id}`} type="number" inputMode="numeric" min={1} placeholder="金額" value={amt} onChange={(e) => setAmt(e.target.value)} /></label>
          )}
          {maybe && <p className="note" style={{ color: "var(--warn)" }}>{maybe}。是的話選「不用記」。</p>}
          <div className="seg" role="group" aria-label="這筆是什麼">
            {acts.map(([k, n]) => <button key={k} className={action === k ? "on" : ""} onClick={() => setAction(k)}>{n}</button>)}
          </div>
          {hint[action] && <p className="note">{hint[action]}</p>}
          {(action === "expense" || action === "income") && (
            <>
              <label className="f">{isOut ? "付給誰／買了什麼" : "收入來源"}<input id={`pd-item-${tx.id}`} maxLength={40} placeholder={isOut ? `例如：婕樂纖進貨` : "例如：雯婷叫貨"} value={item} onChange={(e) => setItem(e.target.value)} /></label>
              <div className="small muted">{isOut ? "從哪個罐子付" : "放進哪個罐子"}</div>
              <div className="seg" role="group" aria-label="哪個罐子">
                {jars.map((j) => <button key={j.key} className={jar === j.key ? "on" : ""} onClick={() => { setJar(j.key); if (isOut && (j.key === "fixed") !== (jar === "fixed")) setCat(catsFor(j.key, sel)[0]); }}>{j.name}</button>)}
              </div>
              <div className="chips" role="group" aria-label="類別">
                {cats.map((c) => <button key={c} className={`chip ${cat === c ? "on" : ""}`} onClick={() => setCat(c)}>{c}</button>)}
              </div>
              <button className="btn primary" disabled={busy || !(amount > 0)} onClick={() => resolve(action)}>{isOut ? `記成支出 ${fmt(amount)}` : `記成收入 ${fmt(amount)}`}</button>
            </>
          )}
          {action === "card" && <CardBill app={app} jar="fixed" history={[]} initialBill={amount || undefined} onDone={() => resolve("card")} />}
          {action === "move" && (here ? (
            <>
              <div className="small muted">{isOut ? `從「${here.name}」轉到` : `轉進「${here.name}」，錢從哪個帳戶來`}</div>
              <div className="chips" role="group" aria-label="另一個帳戶">
                {others.map((a) => <button key={a.id} className={`chip ${other === a.id ? "on" : ""}`} onClick={() => setOther(a.id)}>{a.name}</button>)}
              </div>
              <button className="btn primary" disabled={busy || !other || !(amount > 0)} onClick={moveIt}>記成互轉 {fmt(amount)}</button>
            </>
          ) : <p className="note">「我的資產」裡還沒有{tx.bank}的帳戶，先到「更多 → 我的資產」新增，再回來選。</p>)}
          {(action === "stock" || action === "ignore") && <button className="btn primary" disabled={busy} onClick={() => resolve(action)}>{action === "ignore" ? "確定不用記" : "確定（交易在股票帳記）"}</button>}
        </div>
      )}
    </div>
  );
}
