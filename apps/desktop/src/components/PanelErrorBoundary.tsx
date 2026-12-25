import { Component, type ReactNode } from 'react';

interface PanelErrorBoundaryProps {
  name: string;
  children: ReactNode;
}

interface PanelErrorBoundaryState {
  error: Error | null;
}

/**
 * Isolates panel render failures so secondary tabs (e.g. File Transfer) can recover
 * in-place without tearing down active USB tethering controls.
 */
export class PanelErrorBoundary extends Component<PanelErrorBoundaryProps, PanelErrorBoundaryState> {
  state: PanelErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): PanelErrorBoundaryState {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <section
          role="alert"
          className="card-surface flex flex-col items-start gap-2.5 rounded-2xl p-4 text-xs"
        >
          <p className="font-semibold text-rose-500">{this.props.name} encountered an unexpected error</p>
          <p className="text-muted select-text break-words font-mono leading-relaxed">
            {this.state.error.message || 'Unknown render error'}
          </p>
          <button
            type="button"
            onClick={() => this.setState({ error: null })}
            className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
          >
            Retry {this.props.name}
          </button>
        </section>
      );
    }
    return this.props.children;
  }
}
