(function () {
  function manage(menu, { resolveOpener, onClose }) {
    let closed = false;
    const buttons = [...menu.querySelectorAll('[role="menuitem"]')];
    buttons.forEach((button, index) => { button.tabIndex = index === 0 ? 0 : -1; });
    function close(restoreFocus = false) {
      if (closed) return;
      closed = true;
      menu.remove();
      onClose();
      if (restoreFocus) resolveOpener()?.focus({ preventScroll: true });
    }
    menu.addEventListener("keydown", (event) => {
      const index = buttons.indexOf(document.activeElement);
      let next;
      if (event.key === "ArrowDown") next = (index + 1) % buttons.length;
      else if (event.key === "ArrowUp") next = (index - 1 + buttons.length) % buttons.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = buttons.length - 1;
      else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      } else if (event.key === "Tab") {
        close(true);
        return;
      } else return;
      event.preventDefault();
      buttons.forEach((button, buttonIndex) => { button.tabIndex = buttonIndex === next ? 0 : -1; });
      buttons[next]?.focus({ preventScroll: true });
    });
    buttons[0]?.focus({ preventScroll: true });
    return { close };
  }
  globalThis.LaterOnMenu = { manage };
})();
