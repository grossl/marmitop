import { cn } from "@mt/ui/lib/utils";
import { ExternalLink } from "lucide-react";

/** The map pin of an address (FR-291). Nothing without one. */
export function MapLink({ url, className }: { url: string | null; className?: string }) {
  if (url === null) return null;
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className={cn("flex items-center gap-1 text-primary underline-offset-2 hover:underline", className)}
    >
      Abrir no mapa <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
    </a>
  );
}
