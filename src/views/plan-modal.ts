import { App, Modal, Notice } from 'obsidian';
import type { AIService, CostTracker } from '../core/application';
import { checkPlan, createPlanned, Draft, Source, suggest } from '../planned-note';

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
    const preview = contentEl.createDiv({ attr: { 'aria-live': 'polite' } });
    const action = contentEl.createEl('button', { cls: 'mod-cta' });
    let draft: Draft | undefined;

    const reset = () => {
      preview.empty();
      preview.createEl('p', { text: 'Send nearby text and linked note titles to AI once. Charges may apply.' });
      action.setText('Suggest');
      draft = undefined;
    };
    select.onchange = reset;
    reset();
    action.onclick = async event => {
      if (event.detail > 1 || this.busy || !this.current()) return;
      this.busy = select.disabled = action.disabled = true;
      const plan = this.source.plans[select.selectedIndex];
      try {
        if (draft) {
          const file = await createPlanned(this.app, this.source, plan, draft, this.current);
          const show = this.current();
          this.close();
          if (show) await this.app.workspace.getLeaf().openFile(file)
            .catch(() => new Notice('새 노트를 만들었지만 열지 못했습니다.'));
          return;
        }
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
        draft = result;
        preview.createEl('h3', { text: 'AI draft' });
        preview.createEl('p', { text: draft.topic });
        const points = preview.createEl('ul');
        for (const text of draft.points) points.createEl('li', { text });
        if (draft.tags.length) preview.createEl('p', { text: draft.tags.map(tag => '#' + tag).join(' ') });
        preview.createEl('h4', { text: 'Connections' });
        for (const { file, reason } of draft.connections) {
          preview.createEl('p', { text: file.basename + ' — ' + reason });
        }
        preview.createEl('p', { text: 'Create a permanent note and update this topic’s links in the source.' });
        action.setText('Create & link');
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
