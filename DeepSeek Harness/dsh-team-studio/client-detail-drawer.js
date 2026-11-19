// Presentation-only controlled dialog. The parent owns unsaved-form guards and open state.
export const drawerText = {
  en: { drawerClose: 'Close details' },
  ru: { drawerClose: 'Закрыть подробности' },
};
let headingSequence = 0;
const focusSelector = 'a[href],area[href],button,input,select,textarea,iframe,object,embed,[contenteditable],[tabindex],audio[controls],video[controls],summary';

function tabStops(dialog) {
  const view = dialog.ownerDocument.defaultView;
  return Array.from(dialog.querySelectorAll(focusSelector))
    .filter(node => {
      if (node.tabIndex < 0 || node.disabled || node.matches?.(':disabled') || node.closest('[hidden],[inert]')) return false;
      const style = view?.getComputedStyle?.(node);
      return node.getClientRects().length > 0 && style?.visibility !== 'hidden' && style?.visibility !== 'collapse';
    })
    // Positive tabindex precedes ordinary DOM-order stops, just as native Tab does.
    .map((node, index) => ({ node, index }))
    .sort((a, b) => (a.node.tabIndex > 0 ? a.node.tabIndex : Infinity) - (b.node.tabIndex > 0 ? b.node.tabIndex : Infinity) || a.index - b.index)
    .map(entry => entry.node);
}

export function createDetailDrawer({ React, h, t }) {
  const label = key => { const value = t?.(key); return value && value !== key ? value : drawerText.en[key]; };
  return function DetailDrawer({ open, title, onClose, children, returnFocus }) {
    const dialogRef = React.useRef(null);
    const headingRef = React.useRef(null);
    const headingId = React.useRef(null);
    if (!headingId.current) headingId.current = `team-studio-detail-heading-${++headingSequence}`;
    const latest = React.useRef(null);
    latest.current = { onClose, returnFocus };
    const requestClose = () => latest.current.onClose?.();

    React.useEffect(() => {
      if (!open || !dialogRef.current) return;
      const dialog = dialogRef.current;
      const doc = dialog.ownerDocument;
      const previous = doc.activeElement;
      const focusHeading = () => (headingRef.current ?? dialog).focus();
      focusHeading();
      function keydown(event) {
        if (event.defaultPrevented) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          requestClose();
        } else if (event.key === 'Tab') {
          const stops = tabStops(dialog);
          const index = stops.indexOf(doc.activeElement);
          // Resolve live descendants each time: children can replace forms and controls.
          event.preventDefault();
          if (!stops.length) { focusHeading(); return; }
          const next = index < 0 ? (event.shiftKey ? stops.length - 1 : 0)
            : (index + (event.shiftKey ? -1 : 1) + stops.length) % stops.length;
          stops[next].focus();
        }
      }
      // Bubble phase lets embedded forms consume Escape before the drawer sees it.
      doc.addEventListener('keydown', keydown, false);
      return () => {
        doc.removeEventListener('keydown', keydown, false);
        // Parent can resolve a replaced card in the current DOM, not a stale element.
        if (typeof latest.current.returnFocus === 'function') latest.current.returnFocus();
        else if (previous?.isConnected && typeof previous.focus === 'function') previous.focus();
      };
    }, [open]);

    if (!open) return null;
    return h('div', { className: 'detail-drawer-backdrop', onClick: event => {
      if (event.target === event.currentTarget) requestClose();
    } }, h('section', { className: 'detail-drawer', ref: dialogRef, role: 'dialog',
      'aria-modal': true, 'aria-labelledby': headingId.current, tabIndex: -1 },
    h('header', { className: 'detail-drawer-header' },
      h('h2', { className: 'detail-drawer-title', id: headingId.current, ref: headingRef, tabIndex: -1 }, title),
      h('button', { type: 'button', className: 'detail-drawer-close', 'aria-label': label('drawerClose'), onClick: requestClose }, label('drawerClose'))),
    h('div', { className: 'detail-drawer-body' }, children)));
  };
}
