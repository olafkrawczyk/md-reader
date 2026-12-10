import { useState } from "react";
import type { JSX } from "react";
import type { ExtensionApi } from "../extension";
import type { StatusMessage } from "../state/appShellReducer";
import { ModalSheet, SegmentedControl, Switch } from "../ui/controls";
import { defaultPaper, exportPdf, pdfFileName } from "./exportFlow";
import type { ExportOptions } from "./exportFlow";

interface ExportPdfPanelProps {
  readonly api: ExtensionApi;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onStatus: (message: StatusMessage) => void;
}

const orientations = [
  { value: "portrait", label: "Portrait" },
  { value: "landscape", label: "Landscape" },
] as const;

const papers = [
  { value: "a4", label: "A4" },
  { value: "letter", label: "Letter" },
] as const;

export function ExportPdfPanel({ api, open, onClose, onStatus }: ExportPdfPanelProps): JSX.Element {
  return (
    <ModalSheet open={open} title="Export as PDF" onClose={onClose}>
      <ExportOptionsForm api={api} onClose={onClose} onStatus={onStatus} />
    </ModalSheet>
  );
}

// Mounted only while the sheet is open, so every open starts from the defaults.
function ExportOptionsForm({
  api,
  onClose,
  onStatus,
}: Omit<ExportPdfPanelProps, "open">): JSX.Element {
  const [opts, setOpts] = useState<ExportOptions>(() => ({
    landscape: false,
    paper: defaultPaper(navigator.language),
    pageNumbers: true,
  }));

  const runExport = (): void => {
    const name = api.router.active === null ? "" : pdfFileName(api.router.active.path);
    onClose();
    exportPdf(api, opts)
      .then((result) => {
        if (result === "saved") {
          onStatus({ text: `Exported ${name}`, tone: "ok" });
        }
      })
      .catch((err: unknown) => {
        onStatus({ text: String(err), tone: "error" });
      });
  };

  return (
    <>
      <div className="mdr-settings-group">
        <div className="mdr-setting-row">
          <span className="mdr-setting-label">Orientation</span>
          <SegmentedControl
            label="Orientation"
            options={orientations}
            value={opts.landscape ? "landscape" : "portrait"}
            onChange={(value) => setOpts({ ...opts, landscape: value === "landscape" })}
          />
        </div>
        <div className="mdr-setting-row">
          <span className="mdr-setting-label">Paper</span>
          <SegmentedControl
            label="Paper"
            options={papers}
            value={opts.paper}
            onChange={(value) => setOpts({ ...opts, paper: value === "letter" ? "letter" : "a4" })}
          />
        </div>
        <div className="mdr-setting-row">
          <span className="mdr-setting-label">Page numbers</span>
          <Switch
            label="Page numbers"
            checked={opts.pageNumbers}
            onChange={(pageNumbers) => setOpts({ ...opts, pageNumbers })}
          />
        </div>
      </div>
      <div className="mdr-dialog-actions">
        <button type="button" className="mdr-primary-button" onClick={runExport}>
          Export
        </button>
      </div>
    </>
  );
}
