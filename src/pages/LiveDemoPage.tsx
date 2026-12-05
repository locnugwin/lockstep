import { BackButton } from '@/components/BackButton';
import { Panel } from '@/components/Panel';
import { WebcamFeed } from '@/components/Webcam';

export default function LiveDemoPage() {
  return (
    <div className="flex h-full flex-col">
      <header className="px-4 pt-4 md:px-6 md:pt-6">
        <BackButton />
      </header>

      <main className="grid min-h-0 flex-1 grid-cols-1 gap-4 p-4 md:grid-cols-2 md:gap-6 md:p-6">
        <div className="grid min-h-0 grid-rows-2 gap-4 md:gap-6">
          <Panel label="Coach" />
          <Panel label="Transcript" />
        </div>

        <Panel label="Live feed" className="relative min-h-[50vh] overflow-hidden md:min-h-0">
          <WebcamFeed />
        </Panel>
      </main>
    </div>
  );
}