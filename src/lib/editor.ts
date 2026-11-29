// Shared editor extension assembly for the live editor.
// Undo/redo are plain CodeMirror (owner decision 2026-10-11): the native
// stack is never reset and never escalates to git — an exhausted Ctrl+Z
// does nothing. Going back in time is the history view's job.
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { createPreview, type OpenLink } from './preview.ts';

export type EditorHooks = {
  onOpenLink: OpenLink;
  onUpdate: (u: { docChanged: boolean; state: EditorState }) => void;
};

export function editorExtensions(hooks: EditorHooks): Extension[] {
  return [
    keymap.of([...defaultKeymap, ...historyKeymap]),
    history(),
    EditorView.lineWrapping,
    createPreview(hooks.onOpenLink),
    EditorView.updateListener.of(hooks.onUpdate),
  ];
}
