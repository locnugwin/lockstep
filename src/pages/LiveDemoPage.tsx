import { Panel } from '@/components/Panel';
import { WebcamFeed } from '@/components/Webcam';

export default function LiveDemoPage() {
  return (
    <main className="grid h-full grid-cols-1 gap-4 p-4 md:grid-cols-2 md:gap-6 md:p-6">
      <div className="grid min-h-0 grid-rows-2 gap-4 md:gap-6">
        <Panel label="Coach" />
        <Panel label="Transcript" />
      </div>

      <Panel label="Live feed" className="relative min-h-[50vh] overflow-hidden md:min-h-0">
        <WebcamFeed />
      </Panel>
    </main>
  );
}