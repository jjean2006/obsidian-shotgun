import { App, Modal } from "obsidian";
import type ShotgunPlugin from "../main";
import { Conversation, QuotedContext } from "../types";
import { ShotgunChatPanel } from "./chatView";

/**
 * Optional draggable, resizable floating modal host for ShotgunChatPanel.
 */
export class FloatingChatModal extends Modal {
  private plugin: ShotgunPlugin;
  private initialConversation?: Conversation;
  private panel: ShotgunChatPanel | null = null;
  private dragCleanup: (() => void) | null = null;

  constructor(app: App, plugin: ShotgunPlugin, initialConversation?: Conversation) {
    super(app);
    this.plugin = plugin;
    this.initialConversation = initialConversation;
  }

  getPanel(): ShotgunChatPanel | null {
    return this.panel;
  }

  loadConversation(conv: Conversation, persistLastActive: boolean = true) {
    this.panel?.loadConversation(conv, persistLastActive);
  }

  resetConversation() {
    this.panel?.resetConversation();
  }

  addQuote(quote: QuotedContext) {
    this.panel?.addQuote(quote);
  }

  focusInput() {
    this.panel?.focusInput();
  }

  onOpen() {
    const { containerEl, modalEl, contentEl } = this;
    containerEl.addClass("shotgun-floating-modal-container");
    modalEl.addClass("shotgun-floating-modal-shell");
    contentEl.empty();
    contentEl.addClass("shotgun-floating-modal-body");

    // Dismiss an open @ or [[ mention popover on Escape before closing the modal
    this.scope.register([], "Escape", (evt) => {
      if (this.panel?.dismissPopoverIfOpen()) {
        evt.preventDefault();
        return false;
      }
      this.close();
      return false;
    });

    this.panel = new ShotgunChatPanel(this.app, this.plugin, contentEl, {
      isFloatingModal: true,
      onRequestClose: () => this.close(),
      onHeaderPointerDown: (e: PointerEvent) => this.startWindowDrag(e),
    });
    this.panel.load();
    this.panel.mount(this.initialConversation);
    this.panel.focusInput();
  }

  private startWindowDrag(e: PointerEvent) {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, select, input, textarea, a")) {
      return;
    }

    e.preventDefault();
    const rect = this.modalEl.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const origLeft = rect.left;
    const origTop = rect.top;

    this.modalEl.style.position = "fixed";
    this.modalEl.style.margin = "0";
    this.modalEl.style.left = `${origLeft}px`;
    this.modalEl.style.top = `${origTop}px`;
    this.modalEl.style.width = `${rect.width}px`;
    this.modalEl.style.height = `${rect.height}px`;
    this.modalEl.addClass("is-dragging");

    const onPointerMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      const maxLeft = Math.max(0, window.innerWidth - 120);
      const maxTop = Math.max(0, window.innerHeight - 48);
      const nextLeft = Math.min(Math.max(0, origLeft + dx), maxLeft);
      const nextTop = Math.min(Math.max(0, origTop + dy), maxTop);
      this.modalEl.style.left = `${nextLeft}px`;
      this.modalEl.style.top = `${nextTop}px`;
    };

    const stopDrag = () => {
      this.modalEl.removeClass("is-dragging");
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", stopDrag);
      window.removeEventListener("pointercancel", stopDrag);
      this.dragCleanup = null;
    };

    this.dragCleanup = stopDrag;
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", stopDrag);
    window.addEventListener("pointercancel", stopDrag);
  }

  onClose() {
    this.dragCleanup?.();
    this.dragCleanup = null;
    if (this.panel) {
      this.panel.unload();
      this.panel = null;
    }
    this.contentEl.empty();
    if (this.plugin.floatingChatModal === this) {
      this.plugin.floatingChatModal = null;
    }
  }
}
