import { Boxes, Wrench } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { EnvironmentRefreshCard } from './EnvironmentRefreshCard';
import { EnvironmentRegistry } from './EnvironmentRegistry';
import { ToolsRegistry } from './ToolsRegistry';

export function EnvironmentsTab() {
  return (
    <Tabs defaultValue="environments">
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
      <TabsContent value="environments" className="space-y-5">
        <EnvironmentRegistry />
        <EnvironmentRefreshCard />
      </TabsContent>
      <TabsContent value="tools">
        <ToolsRegistry />
      </TabsContent>
    </Tabs>
  );
}
