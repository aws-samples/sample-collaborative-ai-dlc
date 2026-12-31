import { useTranslation } from 'react-i18next';
import { Boxes, Wrench } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { EnvironmentRegistry } from './EnvironmentRegistry';
import { ToolsRegistry } from './ToolsRegistry';

export function EnvironmentsTab() {
  const { t } = useTranslation();
  return (
    <Tabs defaultValue="environments">
      <TabsList className="mb-5">
        <TabsTrigger value="environments" className="gap-1.5">
          <Boxes className="h-3.5 w-3.5" />
          {t('settings.environments')}
        </TabsTrigger>
        <TabsTrigger value="tools" className="gap-1.5">
          <Wrench className="h-3.5 w-3.5" />
          {t('environmentsTab.tools')}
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
