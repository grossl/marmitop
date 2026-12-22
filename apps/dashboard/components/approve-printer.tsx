"use client";

import { Button } from "@mt/ui/components/button";
import { useState, useTransition } from "react";

import { approvePrintPairingAction } from "@/app/connect-printer/actions";

interface PairingRequest {
  readonly port: number;
  readonly state: string;
  readonly challenge: string;
  readonly device: string;
}

/** FR-255: what the computer will be able to do, then one click. */
export function ApprovePrinter({ request, restaurantName }: { request: PairingRequest; restaurantName: string }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  function approve() {
    setError(null);
    startTransition(async () => {
      const result = await approvePrintPairingAction(request);
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setSent(true);
      window.location.assign(result.data.redirectUrl);
    });
  }

  return (
    <div className="mt-2 space-y-4 text-sm text-muted-foreground">
      <p>
        O computador <strong className="break-words text-foreground">{request.device}</strong> quer imprimir os pedidos
        de <strong className="break-words text-foreground">{restaurantName}</strong>.
      </p>
      <ul className="list-disc space-y-1 pl-5">
        <li>Ele recebe os dados de cada pedido confirmado: itens, nome, telefone e endereço do cliente.</li>
        <li>A impressão automática de pedidos será ligada.</li>
        <li>Você pode remover o acesso em Configurações.</li>
      </ul>
      <p>Autorize só se você acabou de abrir o Marmitop Impressora neste computador.</p>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <Button type="button" className="w-full" disabled={pending || sent} onClick={approve}>
        {sent ? "Voltando para o aplicativo…" : pending ? "Autorizando…" : "Autorizar"}
      </Button>
    </div>
  );
}
