// Public surface of the RPC layer (Phase 2c).
export { RpcServer, sectionsOf, type RpcServerOptions } from './server';
export { RemoteEngine, type RemoteEngineOptions } from './client';
export {
  EngineController,
  engineStorageDir,
  readBaseName,
  type ControllerOptions,
  type CreateEngineContext,
} from './controller';
export { REQ, REQ_DOWN, EVT_UP, EVT_DOWN, RPC_VERSION, RpcBad } from './protocol';
