// Carga Relógio — ponte entre o Apple Watch (Atalhos) e o app Carga no celular.
// Cada pessoa tem um código secreto (token); cada token vive num Durable Object próprio.
//
//   PUT  /p/<token>  (celular)  envia o plano do treino em andamento   -> {ok, marks}
//   GET  /p/<token>  (celular)  lê séries marcadas pelo relógio        -> {plan, marks}
//   GET  /s/<token>  (relógio)  "série feita": marca a próxima série   -> {descanso, msg}
//   GET  /u/<token>  (relógio)  desfaz a última marcação do relógio    -> {descanso, msg}
//   GET  /l/<token>  (relógio)  lista para escolher o exercício        -> {lista:[rótulos]}
//   GET  /s/<token>?x=<rótulo>  marca a próxima série do exercício escolhido na lista
//   GET  /a/<token>  (relógio)  automático: exercício já começado -> marca direto {descanso, msg};
//                               senão -> {lista:[rótulos]} para escolher (o atalho usa "Se lista tem valor")
import { DurableObject } from "cloudflare:workers";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS } });

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    const m = new URL(req.url).pathname.match(/^\/([psulad])\/([A-Za-z0-9_-]{16,64})\/?$/);
    if (!m) return json({ ok: true, app: "Carga Relógio" });
    // "v2:" = sessões novas (as antigas ficaram presas em código velho); o celular reenvia o treino sozinho
    const id = env.SESSION.idFromName("v2:" + m[2]);
    const x = new URL(req.url).searchParams.get("x");
    const body = req.method === "PUT" ? await req.text() : null, ua = req.headers.get("user-agent") || "";
    const call = () => env.SESSION.get(id).handle(m[1], req.method, body, x, ua, CODE);
    try { return await call(); }
    catch (e) { if (String(e && e.message || e).includes("code-update")) return await call(); throw e; }
  },
};

// Versão do código. TROQUE a cada mudança no servidor: a sessão que estiver aberta (o celular consulta
// a cada 4 s e a mantém viva) percebe a diferença, reinicia e passa a rodar o código novo no mesmo toque.
const CODE = "2026-12-15c";

const fmt = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

export class Session extends DurableObject {
  // registro dos últimos toques do relógio (diagnóstico): GET /d/<token>
  async handle(kind, method, body, pick, ua, code) {
    // sessão rodando código antigo: reinicia; o Worker repete o pedido já na versão nova
    if (code && code !== CODE) this.ctx.abort("code-update");
    if (kind === "d") return json({ log: (await this.ctx.storage.get("log")) || [] });
    const res = await this.work(kind, method, body, pick);
    if (kind !== "p") {
      const log = (await this.ctx.storage.get("log")) || [];
      let out = ""; try { out = JSON.stringify(await res.clone().json()).slice(0, 300); } catch {}
      log.push({ at: new Date().toISOString(), k: kind, x: pick, ua: (ua || "").slice(0, 80), out });
      await this.ctx.storage.put("log", log.slice(-30));
    }
    return res;
  }

  async work(kind, method, body, pick) {
    let plan = (await this.ctx.storage.get("plan")) || null;
    let marks = (await this.ctx.storage.get("marks")) || [];
    // último exercício marcado pelo relógio: fica guardado mesmo depois que o celular incorpora a série
    let last = (await this.ctx.storage.get("last")) || null;

    if (kind === "p" && method === "PUT") {
      let p; try { p = JSON.parse(body); } catch { return json({ ok: false, error: "json" }, 400); }
      if (p && p.active === false) { await this.ctx.storage.put({ plan: null, marks: [], last: null }); return json({ ok: true, marks: [] }); }
      if (!p || !Array.isArray(p.items) || body.length > 200000) return json({ ok: false, error: "plano" }, 400);
      // descarta marcações de outro treino ou que o celular já incorporou
      marks = marks.filter(k => k.wid === p.id && !isDone(p, k.item, k.j));
      await this.ctx.storage.put({ plan: p, marks });
      return json({ ok: true, marks });
    }
    if (kind === "p") return json({ plan, marks });

    // exercício "atual": o mais recente entre o que o celular informou (cur) e o último toque no relógio
    if (plan && last && last.wid === plan.id && last.at >= (plan.curAt || 0)) plan = { ...plan, cur: last.item, curAt: last.at };

    let autoNext = null;
    if (kind === "l" || kind === "a") {
      if (!plan) return json({ lista: [NO_PLAN] });
      const opts = options(plan, marks);
      const sug = suggest(plan, marks);
      // /a: exercício já começado e com séries pendentes -> marca direto, sem lista
      if (kind === "a" && sug && sug.inProgress) autoNext = sug;
      // /l (atalho antigo): no meio do exercício a lista tem só ele
      else if (kind === "l" && sug && sug.inProgress && opts.length) return json({ lista: [opts[0].label] });
      else return json({ lista: opts.length ? [...opts.map(o => o.label), UNDO] : [DONE, UNDO] });
    }
    if (!plan) return json({ descanso: 0, msg: "Nenhum treino em andamento. Inicie o treino no celular." });

    const choice = autoNext ? "" : (pick || "").trim();
    // "?x=" veio vazio: o atalho não colou a escolha no endereço. Não marca nada (senão marcaria a série errada).
    if (kind === "s" && pick !== null && !choice)
      return json({ descanso: 0, msg: "⚠ O relógio não enviou o exercício escolhido. No atalho, confira a variável no fim do endereço B (?x=)." });
    if (choice === UNDO) kind = "u";
    else if (choice === NO_PLAN || choice === DONE) return json({ descanso: 0, msg: choice });

    if (kind === "u") {
      const last = marks.pop();
      if (!last) return json({ descanso: 0, msg: "Nada para desfazer." });
      await this.ctx.storage.put("marks", marks);
      const it = plan.items.find(x => x.id === last.item);
      return json({ descanso: 0, msg: `Desfeito: ${it ? it.name : "série"} ${last.j + 1}` });
    }

    // kind === "s": próxima série pendente, na ordem do treino (supersérie alterna entre os exercícios)
    let next = autoNext;
    if (next) {}
    else if (choice) {
      next = options(plan, marks).find(o => o.label === choice || o.label === "▶ " + choice || o.it.name === choice.replace(/^▶ /, "").replace(/ \(\d+\/\d+\)$/, ""));
      if (!next) return json({ descanso: 0, msg: "Esse exercício já foi concluído ou saiu do treino. Toque de novo." });
    } else next = suggest(plan, marks);
    if (!next) return json({ descanso: 0, msg: "Treino completo! Finalize no celular." });
    const now = Date.now();
    marks.push({ wid: plan.id, item: next.it.id, j: next.j, at: now });
    await this.ctx.storage.put({ marks, last: { wid: plan.id, item: next.it.id, at: now } });
    const s = next.it.sets[next.j];
    const after = suggest(plan, marks);
    const rest = next.lastOfBlock ? (next.it.rest || 90) : 15;
    const upNext = after ? `Próxima: ${after.it.name} (${after.j + 1}/${after.it.sets.length})` : "Era a última série!";
    // 1ª linha curta: é o que aparece inteiro no banner do relógio
    const head = !after ? "✓ Última série!" : next.lastOfBlock ? `✓ Descanso ${fmt(rest)}` : "✓ Troque de aparelho";
    return json({
      descanso: after ? rest : 0,
      msg: `${head}\n${next.it.name} ${next.j + 1}/${next.it.sets.length} · ${s.reps ?? "-"}×${s.kg ?? 0}kg\n${upNext}`,
    });
  }
}

const UNDO = "↩ Desfazer última série", NO_PLAN = "Nenhum treino em andamento", DONE = "Treino completo ✓";

// Opções da lista do relógio: um item por exercício com série pendente (a próxima sugerida vem primeiro, com ▶).
// lastOfBlock aqui = nenhum outro exercício da supersérie ainda tem a mesma série pendente (vale em qualquer ordem).
function options(plan, marks) {
  const marked = new Set(marks.map(k => k.item + ":" + k.j));
  const pending = (it, j) => it.sets[j] && !it.sets[j].done && !marked.has(it.id + ":" + j);
  const sug = suggest(plan, marks);
  const out = [];
  for (const it of plan.items) {
    const j = it.sets.findIndex((_, k) => pending(it, k));
    if (j < 0) continue;
    const mates = it.ss ? plan.items.filter(o => o !== it && o.ss === it.ss) : [];
    const lastOfBlock = !mates.some(o => pending(o, j));
    const isSug = sug && sug.it.id === it.id;
    const label = `${isSug ? "▶ " : ""}${it.name} (${j + 1}/${it.sets.length})`;
    const o = { it, j, lastOfBlock, label };
    isSug ? out.unshift(o) : out.push(o);
  }
  return out;
}

// Exercício "atual" = o da série feita mais recente (pelo relógio ou pelo celular).
// A sugestão é a próxima série pendente do bloco dele (o próprio exercício, ou o parceiro na supersérie);
// se o bloco acabou, volta para a ordem do treino.
function suggest(plan, marks) {
  let cur = plan.cur || null, at = plan.curAt || 0;
  for (const k of marks) if (k.at >= at) { at = k.at; cur = k.item; }
  const it = cur && plan.items.find(x => x.id === cur);
  if (it) {
    const block = it.ss ? plan.items.filter(o => o.ss === it.ss) : [it];
    const inBlock = nextSet({ items: block }, marks);
    if (inBlock) return { ...inBlock, inProgress: true };
  }
  return nextSet(plan, marks);
}

function isDone(plan, itemId, j) {
  const it = plan.items.find(x => x.id === itemId);
  return !!(it && it.sets[j] && it.sets[j].done);
}

// Ordem: blocos (exercício solo ou supersérie). Dentro da supersérie: série 1 de A, série 1 de B, série 2 de A...
function nextSet(plan, marks) {
  const marked = new Set(marks.map(k => k.item + ":" + k.j));
  const pending = (it, j) => it.sets[j] && !it.sets[j].done && !marked.has(it.id + ":" + j);
  const blocks = [];
  for (const it of plan.items) {
    const b = blocks[blocks.length - 1];
    if (it.ss && b && b.ss === it.ss) b.items.push(it); else blocks.push({ ss: it.ss || null, items: [it] });
  }
  for (const b of blocks) {
    const rounds = Math.max(...b.items.map(it => it.sets.length));
    for (let j = 0; j < rounds; j++) {
      for (let k = 0; k < b.items.length; k++) {
        const it = b.items[k];
        if (!pending(it, j)) continue;
        // último do bloco nesta rodada = nenhum outro exercício do bloco ainda tem a série j pendente
        const lastOfBlock = !b.items.some(o => o !== it && pending(o, j));
        return { it, j, lastOfBlock };
      }
    }
  }
  return null;
}
