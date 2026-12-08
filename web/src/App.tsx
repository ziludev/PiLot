import { CenterStage } from "./components/layout/CenterStage.tsx";
import { LeftRail } from "./components/layout/LeftRail.tsx";
import { RightInspector } from "./components/layout/RightInspector.tsx";
import { TelemetryBar } from "./components/stream/TelemetryBar.tsx";
import { WorkbenchProvider } from "./state/workbench.tsx";

export function App() {
  return (
    <WorkbenchProvider>
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-zinc-950 text-zinc-100">
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <LeftRail />
          <CenterStage />
          <RightInspector />
        </div>
        <TelemetryBar />
      </div>
    </WorkbenchProvider>
  );
}

export default App;
