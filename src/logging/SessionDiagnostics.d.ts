import { LocalMatlabConnectionOptions } from '../lifecycle/MatlabCommunicationManager'

export const enabled: boolean;
export function configureSessionDiagnostics(options: {
    enabled: boolean;
    managedDesktop: boolean;
    transport: 'default' | 'auto' | 'long-polling';
    handshake: 'default' | 'explicit' | 'lazy';
}, writer: (message: string) => void): void;
export function trace(stage: string, details?: Record<string, unknown>): number | undefined;
export function requestId(value: unknown): string | number | undefined;
export function withIpcRequest<T>(id: string | number, action: () => T): T;
export function getLocalDiagnosticOptions(external: boolean): LocalMatlabConnectionOptions;
export function managedDesktopEnabled(): boolean;
