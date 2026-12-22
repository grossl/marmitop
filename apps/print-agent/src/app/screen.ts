// The app's screen, as HTML (FR-258). Plain forms, no script: the page's policy forbids scripts.

import { realPrinters, suggestPrinter } from "../printers";
import { APP_NAME, APP_VERSION } from "./constants";
import type { Connection } from "./print-loop";
import type { AppSettings } from "./settings-file";

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const STYLE = `
:root{color-scheme:light dark;--bg:#faf8f5;--card:#fff;--text:#1f1a17;--muted:#6b625b;--line:#e6dfd8;--brand:#c2410c;--ok:#15803d;--bad:#b91c1c}
@media(prefers-color-scheme:dark){:root{--bg:#171412;--card:#211d1a;--text:#f5f0eb;--muted:#a89f97;--line:#3a332e;--brand:#ea580c;--ok:#4ade80;--bad:#f87171}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,"Segoe UI",sans-serif}
main{max-width:520px;margin:0 auto;padding:40px 20px}h1{font-size:22px;margin:0 0 20px}h2{font-size:16px;margin:0 0 4px}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin-bottom:16px}
p{margin:4px 0 12px;color:var(--muted)}label{display:block;font-weight:600;margin:12px 0 4px}
select{width:100%;padding:10px;font:inherit;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text)}
button,a.button{display:inline-block;margin-top:16px;padding:10px 18px;font:inherit;font-weight:600;border:0;border-radius:8px;background:var(--brand);color:#fff;text-decoration:none;cursor:pointer}
button.plain{background:none;color:var(--text);border:1px solid var(--line)}form{display:inline}form.block{display:block}
.ok{color:var(--ok)}.bad{color:var(--bad)}.notice{border-left:4px solid var(--brand)}footer{color:var(--muted);font-size:13px}`;

function page(body: string): string {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${APP_NAME}</title><style>${STYLE}</style></head><body><main><h1>${APP_NAME}</h1>${body}<footer>Versão ${escapeHtml(APP_VERSION)}. Você pode fechar esta página: a impressão continua.</footer></main></body></html>`;
}

export const NOTICES = {
  connected: "Conectado. Agora escolha a impressora.",
  saved: "Impressora salva.",
  tested: "Comanda de teste enviada. Confira a impressora.",
  test_failed: "A comanda de teste não foi impressa. Confira se a impressora está ligada e instalada.",
  expired: "A autorização expirou. Conecte de novo.",
  pair_failed: "Não foi possível conectar. Confira a internet e tente de novo.",
  printer_missing: "Essa impressora não está mais instalada. Escolha outra.",
  disconnected: "Este computador foi desconectado.",
} as const;
export type Notice = keyof typeof NOTICES;

const notice = (n: Notice | null) => (n ? `<section class="notice" role="status">${NOTICES[n]}</section>` : "");

export function connectScreen(n: Notice | null, refused = false): string {
  const text = refused
    ? "O acesso deste computador foi removido no Marmitop. Conecte de novo para imprimir."
    : "Entre no Marmitop e autorize este computador a imprimir os pedidos.";
  return page(
    `${notice(n)}<section><h2>Conectar ao Marmitop</h2><p>${text}</p><a class="button" href="/connect">Conectar</a></section>`,
  );
}

export function lockedScreen(): string {
  return page(
    `<section><h2>Já está conectado</h2><p>Para ver ou trocar a impressora, abra o ${APP_NAME} pelo menu Iniciar.</p></section>`,
  );
}

const CONNECTION: Record<Connection, string> = {
  waiting: "Verificando a conexão…",
  online: `<span class="ok">Pronto para imprimir</span>`,
  offline: `<span class="bad">Sem conexão com o Marmitop. Tentando de novo…</span>`,
  refused: `<span class="bad">Acesso removido</span>`,
};

export function mainScreen(input: {
  readonly settings: AppSettings;
  readonly printers: readonly string[];
  readonly connection: Connection;
  readonly lastPrint: { readonly at: Date; readonly error: string | null } | null;
  readonly notice: Notice | null;
}): string {
  const { settings, lastPrint } = input;
  const names = realPrinters(input.printers);
  const selected = settings.printer ?? suggestPrinter(names);
  const status = settings.printer ? CONNECTION[input.connection] : "Escolha a impressora para começar.";
  const last = lastPrint
    ? `<p>Última impressão: ${lastPrint.at.toLocaleTimeString("pt-BR")} ${lastPrint.error ? `<span class="bad">com erro (${escapeHtml(lastPrint.error)})</span>` : ""}</p>`
    : "";
  const option = (value: string, label: string, on: boolean) =>
    `<option value="${escapeHtml(value)}"${on ? " selected" : ""}>${escapeHtml(label)}</option>`;
  const picker =
    names.length === 0
      ? `<p>Nenhuma impressora encontrada. Ligue a impressora, instale o driver do fabricante e atualize esta página.</p><a class="button" href="/">Atualizar</a>`
      : `<form class="block" method="post" action="/printer"><label for="printer">Impressora</label><select id="printer" name="printer" required>${selected && names.includes(selected) ? "" : option("", "Escolha…", true)}${names.map((n) => option(n, n, n === selected)).join("")}</select><label for="columns">Largura do papel</label><select id="columns" name="columns">${option("48", "80 mm", settings.columns !== 32)}${option("32", "58 mm", settings.columns === 32)}</select><button name="test" value="1">Salvar e imprimir teste</button> <button class="plain">Salvar</button></form>`;
  return page(
    `${notice(input.notice)}<section><h2>${escapeHtml(settings.restaurantName ?? "")}</h2><p>${status}</p>${last}</section><section><h2>Impressora</h2>${picker}</section><section><h2>Desconectar</h2><p>Este computador para de imprimir. Para remover o acesso dele, use Configurações no Marmitop.</p><form method="post" action="/disconnect"><button class="plain">Desconectar este computador</button></form></section>`,
  );
}
