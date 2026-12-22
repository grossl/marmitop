"use client";

import type { SettingsView } from "@mt/http";
import { Button } from "@mt/ui/components/button";
import { Input } from "@mt/ui/components/input";
import { Loader2, Plus, Save, Trash2 } from "lucide-react";
import { useRef, useState, useTransition } from "react";
import { toast } from "sonner";

import { saveDeliveryFeesAction } from "@/app/(app)/settings/actions";
import { centsToInput, formatBRL, parseBRLToCents } from "@/components/admin-format";

// "Taxas por bairro" (FR-280, ADR-050). The list saves as a whole.

/** The WhatsApp form shows a list of at most 19 names of 30 characters (FR-283). */
const FORM_NAMES = 19;
const FORM_NAME_CHARS = 30;

interface Row {
  readonly key: number;
  readonly neighborhood: string;
  readonly fee: string;
}

export function DeliveryFeesCard({
  initial,
  defaultFeeCents,
}: {
  initial: SettingsView["deliveryFees"];
  defaultFeeCents: number;
}) {
  const nextKey = useRef(initial.length);
  const [rows, setRows] = useState<readonly Row[]>(() =>
    initial.map((f, key) => ({ key, neighborhood: f.neighborhood, fee: centsToInput(f.feeCents) })),
  );
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [pending, startTransition] = useTransition();

  const change = (next: readonly Row[]) => {
    setRows(next);
    setErrors({});
  };
  const patch = (key: number, p: Partial<Row>) => change(rows.map((r) => (r.key === key ? { ...r, ...p } : r)));
  const names = rows.map((r) => r.neighborhood.trim()).filter((n) => n !== "");
  const typedInForm = names.length > FORM_NAMES || names.some((n) => n.length > FORM_NAME_CHARS);

  function save(e: React.FormEvent) {
    e.preventDefault();
    // A row with nothing in it is not an error. The row indexes below match the server's error paths.
    const filled = rows.filter((r) => r.neighborhood.trim() !== "" || r.fee.trim() !== "");
    const found: Record<string, string> = {};
    const fees = filled.map((r, i) => {
      const feeCents = parseBRLToCents(r.fee);
      if (feeCents === null) found[`fees[${i}].feeCents`] = "Informe um valor, por exemplo 6,00.";
      return { neighborhood: r.neighborhood, feeCents: feeCents ?? 0 };
    });
    setRows(filled);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    startTransition(async () => {
      const result = await saveDeliveryFeesAction({ fees });
      if (result.ok) {
        toast.success("Taxas por bairro salvas.");
        return;
      }
      setErrors(result.error.fieldErrors ?? {});
      toast.error(result.error.message);
    });
  }

  return (
    <form onSubmit={save} className="rounded-xl border border-border bg-card p-5 shadow-sm">
      <h2 className="font-semibold text-foreground">Taxas por bairro</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Defina uma taxa para cada bairro. Bairros fora da lista usam a taxa de entrega padrão (
        {formatBRL(defaultFeeCents)}).
      </p>

      {rows.length > 0 && (
        <ul className="mt-5 space-y-3">
          {rows.map((r, i) => {
            const nameError = errors[`fees[${i}].neighborhood`];
            const feeError = errors[`fees[${i}].feeCents`];
            return (
              <li key={r.key}>
                <div className="flex items-center gap-2">
                  <Input
                    aria-label={`Bairro ${i + 1}`}
                    aria-invalid={nameError !== undefined}
                    placeholder="Bairro"
                    maxLength={60}
                    value={r.neighborhood}
                    onChange={(e) => patch(r.key, { neighborhood: e.target.value })}
                    className="min-w-0 flex-1"
                  />
                  <Input
                    aria-label={`Taxa do bairro ${i + 1} em reais`}
                    aria-invalid={feeError !== undefined}
                    placeholder="R$ 0,00"
                    inputMode="decimal"
                    value={r.fee}
                    onChange={(e) => patch(r.key, { fee: e.target.value })}
                    className="w-24 sm:w-32"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={`Remover ${r.neighborhood || `bairro ${i + 1}`}`}
                    onClick={() => change(rows.filter((x) => x.key !== r.key))}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
                {(nameError ?? feeError) !== undefined && (
                  <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-300">
                    {nameError ?? feeError}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {typedInForm && (
        <p className="mt-3 text-xs text-muted-foreground">
          O formulário do WhatsApp mostra a lista com até {FORM_NAMES} bairros de até {FORM_NAME_CHARS} letras. Com esta
          lista, o cliente digita o bairro. As taxas continuam valendo.
        </p>
      )}

      <div className="mt-5 flex items-center justify-between gap-3">
        <Button
          type="button"
          variant="outline"
          disabled={rows.length >= 200}
          onClick={() => change([...rows, { key: nextKey.current++, neighborhood: "", fee: "" }])}
        >
          <Plus className="h-4 w-4" /> Adicionar bairro
        </Button>
        <Button type="submit" disabled={pending}>
          {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Salvar taxas
        </Button>
      </div>
    </form>
  );
}
