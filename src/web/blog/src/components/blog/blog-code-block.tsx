"use client";

import { useRef, type ComponentPropsWithoutRef } from "react";
import { Check, Copy } from "@/components/icons/lucide";
import { useTransientState } from "@/hooks/use-transient-state";

type BlogCodeBlockProps = ComponentPropsWithoutRef<"pre"> & {
  "data-language"?: string;
};

export function BlogCodeBlock({
  children,
  "data-language": dataLanguage,
  ...props
}: BlogCodeBlockProps) {
  const preRef = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useTransientState<boolean>(1800);

  const handleCopy = async () => {
    const text = preRef.current?.textContent ?? "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // Ignore clipboard failures in restricted contexts.
    }
  };

  const languageLabel =
    dataLanguage && dataLanguage !== "plaintext" && dataLanguage !== "text"
      ? dataLanguage
      : "code";

  return (
    <div className="blog-code-block" data-testid="blog-code-block">
      <div className="blog-code-header">
        <span className="blog-code-lang">{languageLabel}</span>
        <button
          type="button"
          className="blog-code-copy"
          aria-label={copied ? "Copied code" : "Copy code"}
          title={copied ? "Copied" : "Copy code"}
          data-copied={copied ? "true" : undefined}
          onClick={handleCopy}
        >
          {copied ? (
            <Check aria-hidden="true" className="size-3.5" />
          ) : (
            <Copy aria-hidden="true" className="size-3.5" />
          )}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre ref={preRef} data-language={dataLanguage} {...props}>
        {children}
      </pre>
    </div>
  );
}
