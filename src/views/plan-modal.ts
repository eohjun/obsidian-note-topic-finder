import { App, Modal, Notice } from 'obsidian';
import type { AIService, CostTracker } from '../core/application';
import { checkPlan, Source, suggest } from '../planned-note';

export class PlanModal extends Modal {
  private closed = false;
  private busy = false;

  constructor(app: App, readonly source: Source, private ai: AIService, private costs: CostTracker,
    private finished: () => void) {
    super(app);
  }

  private current = () => !this.closed && this.app.workspace.getActiveFile() === this.source.file;

  onClose() {
    this.closed = true;
    this.finished();
  }

  onOpen() {
    const { contentEl } = this;
    this.titleEl.setText('Planned note');
    contentEl.createEl('p', { text: this.source.file.basename });
    const select = contentEl.createEl('select', { attr: { 'aria-label': 'Topic' } });
    for (const plan of this.source.plans) select.createEl('option', { text: plan.title });
    select.style.maxWidth = '100%';
    contentEl.createEl('p', { text: '작성 제안만 보여 줍니다. 노트를 만들거나 원본 링크를 바꾸지 않습니다.' });
    const preview = contentEl.createDiv({ attr: { 'aria-live': 'polite' } });
    const action = contentEl.createEl('button', { cls: 'mod-cta' });

    const reset = () => {
      preview.empty();
      preview.createEl('p', { text: 'Send nearby text and linked note titles to AI once. Charges may apply.' });
      action.setText('Suggest');
      action.style.display = '';
    };
    select.onchange = reset;
    reset();
    action.onclick = async event => {
      if (event.detail > 1 || this.busy || !this.current()) return;
      this.busy = select.disabled = action.disabled = true;
      const plan = this.source.plans[select.selectedIndex];
      try {
        action.setText('Thinking…');
        const latest = await checkPlan(this.app, this.source, plan, this.current);
        const result = await suggest(this.ai, this.costs, latest, plan);
        if (!this.current()) return;
        await checkPlan(this.app, this.source, plan, this.current);
        preview.empty();
        if (typeof result === 'string') {
          preview.createEl('p', { text: result });
          action.setText('Retry');
          return;
        }
        action.style.display = 'none';
        preview.createEl('h3', { text: 'AI draft' });
        preview.createEl('p', { text: result.topic });
        const points = preview.createEl('ul');
        for (const text of result.points) points.createEl('li', { text });
        if (result.tags.length) preview.createEl('p', { text: result.tags.map(tag => '#' + tag).join(' ') });
        preview.createEl('h4', { text: 'Connections' });
        for (const { file, reason } of result.connections) {
          preview.createEl('p', { text: file.basename + ' — ' + reason });
        }
      } catch {
        if (!this.closed) {
          new Notice('노트나 링크를 확인할 수 없습니다. 같은 제목이 있는지 확인하고 대시보드에서 다시 시도하세요.');
          this.close();
        }
      } finally {
        this.busy = select.disabled = action.disabled = false;
      }
    };
  }
}
