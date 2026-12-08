"use client";

import { useRef, useState, type ReactNode } from "react";

type Props = { alt: string; children: ReactNode };

export function BlogImageZoom({ alt, children }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [zoomSrc, setZoomSrc] = useState<string | null>(null);

  function open() {
    const image = buttonRef.current?.querySelector("img");
    if (!image) return;
    const displayed = image.currentSrc || image.src;
    setZoomSrc(displayed.endsWith(".svg") ? displayed : image.src);
    dialogRef.current?.showModal();
    requestAnimationFrame(() => {
      const content = contentRef.current;
      if (content) content.scrollLeft = (content.scrollWidth - content.clientWidth) / 2;
    });
  }

  return (
    <>
      <button ref={buttonRef} type="button" onClick={open} aria-label={`Enlarge: ${alt}`} className="block w-full cursor-zoom-in rounded-lg focus-visible:outline-2 focus-visible:outline-offset-4">{children}</button>
      <dialog ref={dialogRef} aria-label="Enlarged image" onClose={() => { setZoomSrc(null); buttonRef.current?.focus(); }} onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) event.currentTarget.close();
      }} className="fixed inset-0 m-auto max-h-[90vh] w-[94vw] max-w-5xl overflow-hidden rounded-lg bg-white p-4 text-black backdrop:bg-black/70">
        <div className="flex justify-end bg-white"><button type="button" onClick={() => dialogRef.current?.close()} aria-label="Close image" className="rounded px-2 text-3xl">×</button></div>
        <div ref={contentRef} className="max-h-[calc(90vh-5rem)] overflow-auto">
          {zoomSrc && <img src={zoomSrc} alt={alt} className="h-auto w-full" style={zoomSrc.endsWith(".svg") ? { minWidth: 518 } : undefined} />}
        </div>
      </dialog>
    </>
  );
}
