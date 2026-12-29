import { Component, type ReactNode } from 'react';
import { ErrorAlert } from './ErrorAlert';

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
        <section className="card-surface flex flex-col items-start gap-2.5 rounded-2xl p-3.5">
          <div className="w-full">
            <ErrorAlert
              rawError={this.state.error.message || `${this.props.name} encountered an unexpected error`}
            />
          </div>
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
