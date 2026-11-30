import { Bot, Shield } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { AgentGeneralSettings } from '../AgentGeneralSettings';
import { AgentSandboxingCard } from '../AgentSandboxingCard';

export type AgentSubtab = 'general' | 'sandboxing';

interface Props {
  activeTab: AgentSubtab;
  onTabChange: (value: string) => void;
}

// Admin › Agents. Each sub-tab mounts only while open and renders from the
// cached agent settings; a dirty draft guards the sub-tab switch instead of
// keeping the hidden panel mounted.
export function AgentsTab({ activeTab, onTabChange }: Props) {
  return (
    <Tabs value={activeTab} onValueChange={onTabChange}>
      <TabsList className="mb-5">
        <TabsTrigger value="general" className="gap-1.5">
          <Bot className="h-3.5 w-3.5" /> General
        </TabsTrigger>
        <TabsTrigger value="sandboxing" className="gap-1.5">
          <Shield className="h-3.5 w-3.5" /> Sandboxing
        </TabsTrigger>
      </TabsList>
      <TabsContent value="general">
        <AgentGeneralSettings />
      </TabsContent>
      <TabsContent value="sandboxing">
        <AgentSandboxingCard />
      </TabsContent>
    </Tabs>
  );
}
