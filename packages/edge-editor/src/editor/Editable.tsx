import React, { useLayoutEffect, useRef } from 'react';
import { useFiguringEditor } from './EditorContext';

type EditableTag =
  | 'span'
  | 'p'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'div'
  | 'li'
  | 'blockquote'
  | 'strong';

export interface EditableProps {
  id: string;
  as?: EditableTag;
  className?: string;
  multiline?: boolean;
}

/**
 * Reusable in-place copy binding for any structured copy ID.
 * - Normal visitors (`editMode === false`): renders a plain semantic element with zero editor overhead.
 * - Authenticated owner in Edit Mode: renders a caret-stable contentEditable element preserving
 *   100% of live typography, optical reticle outline, coordinate label, and instant draft syncing.
 */
export function Editable({ id, as = 'span', className, multiline = false }: EditableProps) {
  const {
    editMode,
    activeElementId,
    syncNonce,
    getDisplayText,
    getBaseText,
    isModified,
    isProtected,
    beginElementSession,
    updateElementText,
    endElementSession,
    revertElement,
  } = useFiguringEditor();

  const text = getDisplayText(id);
  const modified = isModified(id);
  const protectedEntry = isProtected(id);
  const isActive = editMode && activeElementId === id;

  const elRef = useRef<HTMLElement | null>(null);
  const beforeFocusRef = useRef<string>(text);
  const prevIdRef = useRef<string>(id);
  const prevSyncNonceRef = useRef<number>(syncNonce);

  // Manage DOM textContent imperatively in Edit Mode so React never resets the typing caret,
  // while immediately syncing on editMode activation, route/id switches, and Undo/Redo/Revert/Publish.
  useLayoutEffect(() => {
    const el = elRef.current;
    if (!el || !editMode) return;
    const idChanged = prevIdRef.current !== id;
    const nonceChanged = prevSyncNonceRef.current !== syncNonce;
    prevIdRef.current = id;
    prevSyncNonceRef.current = syncNonce;

    const isFocused = document.activeElement === el;
    if (!isFocused || idChanged || nonceChanged) {
      if (el.textContent !== text) {
        el.textContent = text;
      }
    }
  }, [editMode, id, text, syncNonce]);

  const Tag = as as React.ElementType;

  if (!editMode) {
    return (
      <Tag className={className} data-figuring-id={id}>
        {text}
      </Tag>
    );
  }

  const classes = [
    className,
    'fg-editable',
    modified ? 'fg-editable--modified' : '',
    isActive ? 'fg-editable--active' : '',
    protectedEntry ? 'fg-editable--protected' : '',
  ]
    .filter(Boolean)
    .join(' ');

  function handleMouseDown(e: React.MouseEvent<HTMLElement>) {
    e.stopPropagation();
  }

  function handleClick(e: React.MouseEvent<HTMLElement>) {
    e.preventDefault();
    e.stopPropagation();
    elRef.current?.focus();
  }

  function handleFocus() {
    beforeFocusRef.current = getDisplayText(id);
    beginElementSession(id);
  }

  function handleBlur() {
    endElementSession(id);
  }

  function handleInput(e: React.FormEvent<HTMLElement>) {
    const raw = e.currentTarget.textContent ?? '';
    updateElementText(id, raw);
  }

  function handlePaste(e: React.ClipboardEvent<HTMLElement>) {
    e.preventDefault();
    const plain = e.clipboardData.getData('text/plain');
    const sanitized = multiline ? plain : plain.replace(/[\r\n]+/g, ' ');
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) {
      const current = e.currentTarget.textContent ?? '';
      e.currentTarget.textContent = current + sanitized;
      updateElementText(id, e.currentTarget.textContent);
      return;
    }
    const range = sel.getRangeAt(0);
    range.deleteContents();
    const textNode = document.createTextNode(sanitized);
    range.insertNode(textNode);
    range.setStartAfter(textNode);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    updateElementText(id, e.currentTarget.textContent ?? '');
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLElement>) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      const el = elRef.current;
      const restore = beforeFocusRef.current;
      if (el) {
        el.textContent = restore;
      }
      updateElementText(id, restore);
      el?.blur();
      return;
    }

    if (e.key === 'Enter' && !multiline) {
      e.preventDefault();
      e.stopPropagation();
      elRef.current?.blur();
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.altKey && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      revertElement(id);
      if (elRef.current) {
        elRef.current.textContent = getBaseText(id);
      }
    }
  }

  return (
    <Tag
      ref={elRef}
      className={classes}
      data-figuring-id={id}
      data-figuring-editable="true"
      data-figuring-modified={modified ? 'true' : 'false'}
      data-figuring-coord={id}
      contentEditable={true}
      suppressContentEditableWarning={true}
      spellCheck={false}
      role="textbox"
      aria-label={`Edit ${id}`}
      onMouseDown={handleMouseDown}
      onClick={handleClick}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onInput={handleInput}
      onPaste={handlePaste}
      onKeyDown={handleKeyDown}
    />
  );
}
