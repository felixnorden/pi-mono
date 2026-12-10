import { NodeSocket, NodeSocketServer } from "@effect/platform-node";
import { Layer } from "effect";
import * as Socket from "effect/socket/Socket";
import * as SocketServer from "effect/socket/SocketServer";

/**
 * The platform bindings for the one session socket: a unix domain socket path
 * on macOS and Linux, the same `path` option as a Windows named pipe. The
 * supervisor binds the server; a child dials the client. Both are built from
 * the platform constructors, so this module never asks another module for a
 * layer.
 */

/** The supervisor's server binding for one derived session path. */
export const socketServerLayer = (
  path: string,
): Layer.Layer<SocketServer.SocketServer, SocketServer.SocketServerError> =>
  Layer.effect(SocketServer.SocketServer, NodeSocketServer.make({ path }));

/** The child's client binding; it reconnects by default, which is how control resumes. */
export const socketLayer = (
  path: string,
  openTimeoutMs = 2_000,
): Layer.Layer<Socket.Socket, Socket.SocketError> =>
  Layer.effect(Socket.Socket, NodeSocket.makeNet({ path, openTimeout: openTimeoutMs }));
