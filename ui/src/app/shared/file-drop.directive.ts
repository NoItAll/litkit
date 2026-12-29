import { Directive, HostBinding, HostListener, input, output, signal } from '@angular/core';

/**
 * Reusable drag-and-drop file upload directive.
 * Tracks nested `dragenter`/`dragleave` depth accurately, toggles `.drag-over` on the host,
 * and emits `filesDropped` with the dropped `File[]`.
 */
@Directive({
  selector: '[lkFileDrop]',
  exportAs: 'lkFileDrop',
  standalone: true,
})
export class FileDropDirective {
  readonly disabled = input<boolean>(false);
  readonly filesDropped = output<File[]>();
  readonly dragOverChange = output<boolean>();

  readonly dragOver = signal(false);
  private dragDepth = 0;

  @HostBinding('class.drag-over')
  get isDragOver(): boolean {
    return this.dragOver();
  }

  reset(): void {
    this.dragDepth = 0;
    if (this.dragOver()) {
      this.dragOver.set(false);
      this.dragOverChange.emit(false);
    }
  }

  private hasFiles(ev: DragEvent): boolean {
    const types = ev.dataTransfer?.types;
    if (!types) return false;
    return Array.from(types).includes('Files');
  }

  @HostListener('dragenter', ['$event'])
  onDragEnter(ev: DragEvent): void {
    if (!this.hasFiles(ev)) return;
    ev.preventDefault();
    if (this.disabled()) return;
    this.dragDepth += 1;
    if (!this.dragOver()) {
      this.dragOver.set(true);
      this.dragOverChange.emit(true);
    }
  }

  @HostListener('dragover', ['$event'])
  onDragOver(ev: DragEvent): void {
    if (!this.hasFiles(ev)) return;
    ev.preventDefault();
    if (ev.dataTransfer) {
      ev.dataTransfer.dropEffect = this.disabled() ? 'none' : 'copy';
    }
  }

  @HostListener('dragleave', ['$event'])
  onDragLeave(ev: DragEvent): void {
    if (this.dragDepth <= 0) return;
    ev.preventDefault();
    this.dragDepth = Math.max(0, this.dragDepth - 1);
    if (this.dragDepth === 0 && this.dragOver()) {
      this.dragOver.set(false);
      this.dragOverChange.emit(false);
    }
  }

  @HostListener('drop', ['$event'])
  onDrop(ev: DragEvent): void {
    if (!this.hasFiles(ev)) return;
    ev.preventDefault();
    this.reset();
    if (this.disabled()) return;
    const files = Array.from(ev.dataTransfer?.files ?? []);
    if (files.length > 0) {
      this.filesDropped.emit(files);
    }
  }
}
