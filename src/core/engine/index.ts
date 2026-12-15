// Public surface of the engine (Phase 2c). The vscode layer (Phase 4) imports from here and from ../rpc.
export * from './types';
export { Engine, isWindowId, topLevelItems, type EngineLog, type EngineOptions, type EngineSettings, type SettingsSource } from './engine';
export { WindowRegistry, type WindowState } from './windows';
export * from './messages';
export { placeholderSnapshot } from './placeholder';
