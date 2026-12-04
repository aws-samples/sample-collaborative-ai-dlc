import { FileImage, FileSymlink, FileText } from 'lucide-react';

export function DiscussionAttachmentIcon({ type }: { type: 'document' | 'image' | 'artifact' }) {
  if (type === 'image') return <FileImage aria-hidden="true" className="h-4 w-4 shrink-0" />;
  if (type === 'document') return <FileText aria-hidden="true" className="h-4 w-4 shrink-0" />;
  return <FileSymlink aria-hidden="true" className="h-4 w-4 shrink-0" />;
}
