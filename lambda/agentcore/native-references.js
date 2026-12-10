// The files of a native intent in its workspace: the attachments of the intent
// and the files of every accepted answer, read-only at `.aidlc/references`
// beside the repositories (attachments.js), where a run of the coding CLI
// reads them.
//
// The list is the row's: what a member attached when the intent was made, and
// what the answer route accepted with an answer (shared/intent-attachment-keys.js).
// A file that was uploaded for a question and not sent with its answer is not
// on it, and never reaches the workspace. An answer adds files while the
// intent runs, so the files are put in place by prepare and again before
// every turn: a turn finds the files of the answer it is given, and the first
// turn of a resumed run finds the files of the answers before it.
//
// Prepare and a turn of one execution share a reservation (native-prepare.js),
// and a native process ends with its launch, so no process of the intent runs
// while the directory is replaced.

import path from 'node:path';
import { executionAttachments } from '../shared/intent-attachment-keys.js';
import {
  ATTACHMENTS_DIR,
  attachmentReferences,
  materializeAttachments as defaultMaterializeAttachments,
} from './attachments.js';
import { NATIVE_WORKSPACE_ROOT, realDirectory } from './native-workspace.js';

// Where each file of the intent is, from the workspace, and what it came with:
// `intent` for an attachment of the intent, `reply` for a file of the answer
// that the gate `repliedTo` holds, which is the answer a turn is given, and
// `answer` for a file of any other answer.
export const nativeReferences = (meta, { repliedTo = null } = {}) =>
  attachmentReferences(executionAttachments(meta)).map(
    ({ path: file, filename, mimeType, humanTaskId }) => ({
      path: file,
      filename,
      mimeType,
      source: !humanTaskId ? 'intent' : humanTaskId === repliedTo ? 'reply' : 'answer',
    }),
  );

// Put the files of the intent into its workspace. Null when they are there,
// or the reason they are not. An intent without files has no directory for
// them, and nothing is touched.
//
// The runtime does this itself, outside the scope of the workspace, and it
// sees the whole storage. So the workspace has to be a real directory at
// every level below the root of the storage, as the scope asks before it is
// entered, and every level from there down to the files a real directory or
// not there yet: these writes replace a directory, and must not replace one
// of another workspace, nor make one where no workspace is. A check and then
// a write, which holds while no process of the intent runs beside it.
export const placeNativeReferences = async ({
  meta,
  workspace,
  root = NATIVE_WORKSPACE_ROOT,
  materializeAttachments = defaultMaterializeAttachments,
}) => {
  const attachments = executionAttachments(meta);
  if (attachments.length === 0) return null;
  if ((await realDirectory(root, path.relative(root, workspace))) !== true) {
    return {
      reason: 'native_workspace_invalid',
      detail: 'The native workspace is not a directory',
    };
  }
  if ((await realDirectory(workspace, path.normalize(ATTACHMENTS_DIR))) === false) {
    return {
      reason: 'native_workspace_invalid',
      detail: 'The place of the attachments is not a directory',
    };
  }
  try {
    await materializeAttachments({ workspaceDir: workspace, attachments });
  } catch (error) {
    return { reason: 'attachment_materialization_failed', detail: error.message };
  }
  return null;
};
