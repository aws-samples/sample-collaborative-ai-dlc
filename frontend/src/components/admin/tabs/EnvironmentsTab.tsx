import { useState } from 'react';
import { Boxes, Wrench } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { EnvironmentRegistry } from './EnvironmentRegistry';
import { ToolsRegistry } from './ToolsRegistry';

interface Props {
  activeTab?: 'environments' | 'tools';
  onTabChange?: (value: string) => void;
}

export function EnvironmentsTab({ activeTab: controlledTab, onTabChange }: Props) {
  const [localTab, setLocalTab] = useState<'environments' | 'tools'>('environments');
  const activeTab = controlledTab ?? localTab;

  return (
    <Tabs
      value={activeTab}
      onValueChange={(value) => {
        if (onTabChange) onTabChange(value);
        else setLocalTab(value as 'environments' | 'tools');
      }}
    >
      <TabsList className="mb-5">
        <TabsTrigger value="environments" className="gap-1.5">
          <Boxes className="h-3.5 w-3.5" />
          Environments
        </TabsTrigger>
        <TabsTrigger value="tools" className="gap-1.5">
          <Wrench className="h-3.5 w-3.5" />
          Tools
        </TabsTrigger>
      </TabsList>
      <TabsContent value="environments">
        <EnvironmentRegistry />
      </TabsContent>
      <TabsContent value="tools">
        <ToolsRegistry />
      </TabsContent>
    </Tabs>
  );
}
