import { NodeSocket, NodeSocketServer } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import * as FileSystem from "effect/FileSystem";
import * as Socket from "effect/socket/Socket";
import * as SocketServer from "effect/socket/SocketServer";
import { restrictSocket } from "./endpoint.ts";

/**
 * The platform bindings for the one session socket: a unix domain socket path
 * on macOS and Linux, the same `path` option as a Windows named pipe. The
 * supervisor binds the server; a child dials the client. Both are built from
 * the platform constructors, so this module never asks another module for a
 * layer.
 */

/**
 * The supervisor's server binding for one derived session path. A unix socket is
 * narrowed to its owner after the bind; the Windows named pipe has no mode.
 */
export const socketServerLayer = (
  path: string,
): Layer.Layer<SocketServer.SocketServer, SocketServer.SocketServerError, FileSystem.FileSystem> =>
  Layer.effect(
    SocketServer.SocketServer,
    Effect.gen(function* () {
      const server = yield* NodeSocketServer.make({ path });
      yield* restrictSocket(path);
      return server;
    }),
  );

/** The child's client binding; it reconnects by default, which is how control resumes. */
export const socketLayer = (
  path: string,
  openTimeoutMs = 2_000,
): Layer.Layer<Socket.Socket, Socket.SocketError> =>
  Layer.effect(Socket.Socket, NodeSocket.makeNet({ path, openTimeout: openTimeoutMs }));
