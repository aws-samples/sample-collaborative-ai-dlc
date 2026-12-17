import { useEffect, useState } from 'react';
import * as Y from 'yjs';
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { CollaborativeTextarea } from '@/components/CollaborativeTextarea';
import { PresenceAvatars } from '@/components/domain/PresenceAvatars';
import { DiscussionInput } from '@/components/discussion/DiscussionInput';
import { DiscussionThread } from '@/components/discussion/DiscussionThread';
import { ArtifactCard } from '@/components/intent/ArtifactCard';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { DiscussionMessage } from '@/services/discussions';
import { generateColor } from '@/utils/colors';
import { LocalGateForm } from './LocalGateForm';

const PEOPLE = [
  { userId: 'preview-author', displayName: 'You (demo)' },
  { userId: 'preview-reviewer', displayName: 'Reviewer (demo)' },
] as const;
type Person = (typeof PEOPLE)[number];

export const PREVIEW_GOAL =
  "Refresh the documentation site's dependencies.\nKeep this change focused on compatible updates.\nValidate the documentation build before review.";

export function createPreviewRoom() {
  const peers = PEOPLE.map((person) => {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    const color = generateColor(person.userId);
    awareness.setLocalStateField('user', {
      name: person.displayName,
      color,
      colorLight: `${color}33`,
    });
    return { ...person, doc, awareness, text: doc.getText('goal') };
  });
  const [author, reviewer] = peers;
  author.text.insert(0, PREVIEW_GOAL);
  Y.applyUpdate(reviewer.doc, Y.encodeStateAsUpdate(author.doc));
  const bridge = Symbol('in-memory preview');
  const disconnect = peers.map((source, index) => {
    const target = peers[1 - index];
    const forwardText = (update: Uint8Array, origin: unknown) => {
      if (origin !== bridge) Y.applyUpdate(target.doc, update, bridge);
    };
    const forwardAwareness = (
      change: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown,
    ) => {
      if (origin === bridge) return;
      applyAwarenessUpdate(
        target.awareness,
        encodeAwarenessUpdate(source.awareness, [
          ...change.added,
          ...change.updated,
          ...change.removed,
        ]),
        bridge,
      );
    };
    source.doc.on('update', forwardText);
    source.awareness.on('update', forwardAwareness);
    applyAwarenessUpdate(
      target.awareness,
      encodeAwarenessUpdate(source.awareness, [source.doc.clientID]),
      bridge,
    );
    return () => {
      source.doc.off('update', forwardText);
      source.awareness.off('update', forwardAwareness);
    };
  });
  return {
    peers,
    destroy() {
      disconnect.forEach((stop) => stop());
      peers.forEach(({ awareness, doc }) => {
        awareness.destroy();
        doc.destroy();
      });
    },
  };
}

function message(person: Person, content: string, mentions: string[] = []): DiscussionMessage {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    discussionId: 'preview-discussion',
    sprintId: '',
    authorId: person.userId,
    authorName: person.displayName,
    authorType: 'user',
    content,
    mentions,
    createdAt: now,
    updatedAt: now,
  };
}

const initialMessages = (): DiscussionMessage[] => [
  message(PEOPLE[0], 'Let us keep major upgrades out of this change.'),
  message(PEOPLE[1], 'Agreed. Please include the documentation build in the review evidence.'),
  {
    ...message(
      PEOPLE[0],
      '**Example AI response:** The draft plan includes compatible updates and a documentation build. The team reviews the scope before implementation.',
    ),
    authorId: 'preview-agent',
    authorName: 'Planning agent (example)',
    authorType: 'agent',
  },
];

export function CollaborationPreview() {
  const [room, setRoom] = useState<ReturnType<typeof createPreviewRoom> | null>(null);
  const [tab, setTab] = useState('edit');
  const [messages, setMessages] = useState(initialMessages);
  const [speaker, setSpeaker] = useState<Person>(PEOPLE[0]);
  const [typing, setTyping] = useState(false);
  const [decision, setDecision] = useState<string | null>(null);
  useEffect(() => {
    const next = createPreviewRoom();
    setRoom(next);
    return () => next.destroy();
  }, []);

  return (
    <TooltipProvider>
      <main className="min-h-screen bg-background text-foreground">
        <div className="mx-auto max-w-5xl space-y-6 px-4 py-8 sm:px-8">
          <header className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-1">
                <p className="text-sm font-semibold text-muted-foreground">
                  Collaborative AI-DLC / interactive preview
                </p>
                <h1 className="text-3xl font-extrabold">One goal. A team around it.</h1>
              </div>
              <div className="flex items-center gap-3">
                <PresenceAvatars
                  users={PEOPLE.map((person) => ({
                    ...person,
                    displayName: person.displayName.replace(' (demo)', ''),
                    activity: 'Demo participant',
                  }))}
                />
                <span className="text-sm text-muted-foreground">2 demo participants</span>
              </div>
            </div>
            <p className="max-w-3xl text-base leading-6">
              Write the intent together, discuss the agent&apos;s plan, and make a shared decision
              before work proceeds.
            </p>
            <div role="note" className="rounded-lg border bg-muted p-4 text-sm leading-6">
              <strong>Preview only.</strong> Both participants are simulated in this browser. Editor
              changes really sync through Yjs; AI replies and the plan are examples. Nothing is
              saved, no AI runs, and your real task is not touched. Refresh resets the preview.
            </div>
          </header>

          <Tabs value={tab} onValueChange={setTab} className="space-y-4">
            <TabsList className="grid h-auto w-full grid-cols-3 rounded-none border-b bg-transparent p-0">
              {[
                ['edit', 'Edit Together'],
                ['discuss', 'Team Discussion'],
                ['review', 'Human Decision'],
              ].map(([value, label]) => (
                <TabsTrigger
                  key={value}
                  value={value}
                  className="min-h-12 whitespace-normal rounded-none border-b-2 border-transparent px-2 py-3 text-sm font-semibold data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none sm:text-lg"
                >
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>

            <TabsContent value="edit" className="space-y-4">
              <section
                aria-labelledby="preview-edit-heading"
                className="space-y-4 rounded-lg border bg-card p-4"
              >
                <div className="space-y-1">
                  <h2 id="preview-edit-heading" className="text-xl font-extrabold">
                    Co-author the same intent
                  </h2>
                  <p className="text-sm text-muted-foreground">
                    Type in either view. The other mirrors your edits and shows the remote cursor.
                  </p>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  {room?.peers.map((peer) => (
                    <div key={peer.userId} className="space-y-2">
                      <Label htmlFor={`goal-${peer.userId}`} className="text-base font-semibold">
                        {peer.displayName}
                      </Label>
                      <CollaborativeTextarea
                        id={`goal-${peer.userId}`}
                        aria-label={`${peer.displayName} shared goal`}
                        yText={peer.text}
                        awareness={peer.awareness}
                        rows={8}
                        className="rounded-md border bg-background p-4 text-base leading-6"
                      />
                    </div>
                  ))}
                </div>
                <p className="text-sm text-muted-foreground">
                  These are two independent Yjs documents, not two inputs overwriting one string.
                  The connected product synchronizes them between authenticated teammates.
                </p>
              </section>
              <div className="flex justify-end">
                <Button size="lg" onClick={() => setTab('discuss')}>
                  Discuss together
                </Button>
              </div>
            </TabsContent>

            <TabsContent value="discuss" className="space-y-4">
              <section
                aria-labelledby="preview-discussion-heading"
                className="overflow-hidden rounded-lg border bg-card"
              >
                <div className="space-y-1 border-b p-4">
                  <h2 id="preview-discussion-heading" className="text-xl font-extrabold">
                    Keep the discussion beside the work
                  </h2>
                  <p className="text-sm text-muted-foreground">
                    This example thread is about the draft plan. Post as either demo participant;
                    the connected product also supports mentions and artifact-specific threads.
                  </p>
                </div>
                <div className="max-h-72 overflow-y-auto">
                  <DiscussionThread
                    messages={messages}
                    pending={[]}
                    currentUserId={PEOPLE[0].userId}
                    hasMoreOlder={false}
                    loadingOlder={false}
                    onLoadOlder={() => {}}
                    onRetry={() => {}}
                    typingUsers={typing && speaker !== PEOPLE[0] ? [speaker.displayName] : []}
                  />
                </div>
                <div className="space-y-2 border-t p-4">
                  <Label htmlFor="preview-speaker">Post as (demo)</Label>
                  <Select
                    value={speaker.userId}
                    onValueChange={(id) => {
                      const person = PEOPLE.find((candidate) => candidate.userId === id);
                      if (!person) throw new Error('Unknown preview participant');
                      setSpeaker(person);
                      setTyping(false);
                    }}
                  >
                    <SelectTrigger id="preview-speaker">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {PEOPLE.map((person) => (
                        <SelectItem key={person.userId} value={person.userId}>
                          {person.displayName}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <DiscussionInput
                  members={[
                    { userId: PEOPLE[0].userId, email: 'author@example.invalid', role: 'member' },
                    { userId: PEOPLE[1].userId, email: 'reviewer@example.invalid', role: 'member' },
                  ]}
                  onTyping={setTyping}
                  onSend={(content, mentions) =>
                    setMessages((previous) => [...previous, message(speaker, content, mentions)])
                  }
                />
              </section>
              <div className="flex justify-end">
                <Button size="lg" variant="ghost" onClick={() => setTab('review')}>
                  Review the plan
                </Button>
              </div>
            </TabsContent>

            <TabsContent value="review" className="space-y-4">
              <ArtifactCard
                artifact={{
                  id: 'preview-plan',
                  title: 'Example implementation plan',
                  artifactType: 'implementation-plan',
                  content:
                    '_Illustrative plan, not an executed task._\n\n1. Update compatible dependency ranges.\n2. Regenerate the lockfile with the package manager in an isolated runtime.\n3. Build the documentation and present the diff for team review.\n\n**Proposed scope:** `package.json`, `pnpm-lock.yaml`.',
                }}
                heading={<h2 className="text-xl font-extrabold">Example implementation plan</h2>}
              />
              <section
                aria-labelledby="preview-decision-heading"
                className="space-y-4 rounded-lg border bg-card p-4"
              >
                <div className="space-y-1">
                  <h2 id="preview-decision-heading" className="text-xl font-extrabold">
                    Reviewer&apos;s decision
                  </h2>
                  <p className="text-sm text-muted-foreground">
                    The team can discuss the artifact before an authorized person answers the gate.
                    This button records only a demo decision, not approval of your real task.
                  </p>
                </div>
                {decision ? (
                  <p role="status" className="rounded border bg-muted p-4">
                    Reviewer (demo) recorded: <strong>{decision}</strong>. The decision also appears
                    in the demo discussion. No real run was approved or started.
                  </p>
                ) : (
                  <LocalGateForm
                    gate={{
                      id: 'preview-gate',
                      text: 'Approve this example plan after the team discussion?',
                      option: 'Approve preview plan',
                    }}
                    disabled={false}
                    onAnswer={async (answer) => {
                      setDecision(answer);
                      setMessages((previous) => [
                        ...previous,
                        message(
                          PEOPLE[1],
                          `**Demo decision:** ${answer}. No real run was started.`,
                        ),
                      ]);
                    }}
                  />
                )}
              </section>
              <Button variant="ghost" onClick={() => setTab('discuss')}>
                Back to discussion
              </Button>
            </TabsContent>
          </Tabs>

          <footer className="space-y-2 border-t pt-4 text-sm leading-6 text-muted-foreground">
            <p>
              Uses the product&apos;s existing shared editor, presence avatars, discussion thread,
              artifact card, and structured answer form.
            </p>
            <p>
              Not connected here: multi-user sign-in, cross-device synchronization, durable
              discussion history, live agent progress, or workflow execution. Those need the real
              collaboration and application-event services.
            </p>
          </footer>
        </div>
      </main>
    </TooltipProvider>
  );
}
