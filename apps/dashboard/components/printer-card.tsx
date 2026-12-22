"use client";

import type { ApiKeyListItem } from "@mt/http";
import { Button } from "@mt/ui/components/button";
import { Download, ExternalLink } from "lucide-react";
import { useTransition } from "react";
import { toast } from "sonner";

import { revokeApiKeyAction } from "@/app/(app)/settings/actions";

/** The print app's screen, on the computer that shows this page (ADR-051). */
const LOCAL_APP_URL = "http://127.0.0.1:47813/";

/** FR-259: download the print app, open it, and manage the connected computers. */
export function PrinterCard({ keys, downloadUrl }: { keys: ApiKeyListItem[]; downloadUrl: string }) {
  const [pending, startTransition] = useTransition();
  const computers = keys.filter((k) => k.scope === "print" && !k.revokedAt);

  function disconnect(key: ApiKeyListItem) {
    if (!window.confirm(`Desconectar "${key.name}"? Esse computador para de imprimir os pedidos.`)) return;
    startTransition(async () => {
      const result = await revokeApiKeyAction({ id: key.id });
      if (result.ok) toast.success("Computador desconectado.");
      else toast.error(result.error.message);
    });
  }

  return (
    <div className="rounded-xl border border-border bg-card p-5 shadow-sm">
      <h2 className="font-semibold text-foreground">Impressora de pedidos</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Instale o aplicativo no computador ligado à impressora. Ele imprime cada pedido confirmado, mesmo com o
        navegador fechado.
      </p>
      <ol className="mt-4 list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
        <li>Baixe e abra o Marmitop Impressora (Windows 10 ou mais novo).</li>
        <li>Clique em Conectar e autorize o computador.</li>
        <li>Escolha a impressora e imprima um teste.</li>
      </ol>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button asChild className="gap-2">
          <a href={downloadUrl}>
            <Download className="h-4 w-4" />
            Baixar para Windows
          </a>
        </Button>
        <Button asChild variant="outline" className="gap-2">
          <a href={LOCAL_APP_URL} target="_blank" rel="noreferrer">
            <ExternalLink className="h-4 w-4" />
            Já instalei: abrir
          </a>
        </Button>
      </div>
      {computers.length > 0 && (
        <ul className="mt-5 space-y-2">
          {computers.map((key) => (
            <li
              key={key.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3"
            >
              <div className="min-w-0">
                <p className="break-words text-sm font-medium text-foreground">{key.name}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Último contato:{" "}
                  {key.lastUsedAt
                    ? new Date(key.lastUsedAt).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })
                    : "nunca"}
                </p>
              </div>
              <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => disconnect(key)}>
                Desconectar
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
