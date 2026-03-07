/**
 * Unit tests for project-dir parsing and normalization.
 */

import {
  parseProjectDir,
  isRemoteProjectDir,
  formatSshTarget,
  formatSshPortArg,
  normalizeProjectDir,
  type RemoteProjectDir,
} from "../shared/project-dir.js";

describe("project-dir", () => {
  describe("parseProjectDir", () => {
    it("parses ssh://host/path as remote", () => {
      const r = parseProjectDir("ssh://host/path/to/project");
      expect(r.kind).toBe("remote");
      expect((r as RemoteProjectDir).host).toBe("host");
      expect((r as RemoteProjectDir).path).toBe("/path/to/project");
      expect((r as RemoteProjectDir).user).toBeUndefined();
      expect((r as RemoteProjectDir).port).toBeUndefined();
    });

    it("parses ssh://user@host/path as remote", () => {
      const r = parseProjectDir("ssh://user@host/path");
      expect(r.kind).toBe("remote");
      expect((r as RemoteProjectDir).user).toBe("user");
      expect((r as RemoteProjectDir).host).toBe("host");
      expect((r as RemoteProjectDir).path).toBe("/path");
    });

    it("parses ssh://user@host:2222/path with port", () => {
      const r = parseProjectDir("ssh://user@host:2222/path");
      expect(r.kind).toBe("remote");
      expect((r as RemoteProjectDir).user).toBe("user");
      expect((r as RemoteProjectDir).host).toBe("host");
      expect((r as RemoteProjectDir).port).toBe(2222);
      expect((r as RemoteProjectDir).path).toBe("/path");
    });

    it("parses SCP-style user@host:path as remote", () => {
      const r = parseProjectDir("user@host:/workspaces/project");
      expect(r.kind).toBe("remote");
      expect((r as RemoteProjectDir).user).toBe("user");
      expect((r as RemoteProjectDir).host).toBe("host");
      expect((r as RemoteProjectDir).path).toBe("/workspaces/project");
    });

    it("parses SCP-style host:path as remote", () => {
      const r = parseProjectDir("host:/var/repo");
      expect(r.kind).toBe("remote");
      expect((r as RemoteProjectDir).host).toBe("host");
      expect((r as RemoteProjectDir).path).toBe("/var/repo");
    });

    it("parses local path as local", () => {
      const r = parseProjectDir("/tmp/project");
      expect(r.kind).toBe("local");
      expect(r.path).toBe("/tmp/project");
    });

    it("parses path with tilde as local", () => {
      const r = parseProjectDir("~/workspace/proj");
      expect(r.kind).toBe("local");
      expect(r.path).toMatch(/workspace\/proj$/);
    });

    it("treats path without ssh:// or colon as local", () => {
      const r = parseProjectDir("relative/path");
      expect(r.kind).toBe("local");
      expect(r.path).toMatch(/relative\/path$/);
    });
  });

  describe("isRemoteProjectDir", () => {
    it("returns true for remote", () => {
      expect(isRemoteProjectDir(parseProjectDir("ssh://h/p"))).toBe(true);
    });

    it("returns false for local", () => {
      expect(isRemoteProjectDir(parseProjectDir("/tmp"))).toBe(false);
    });
  });

  describe("formatSshTarget", () => {
    it("returns user@host when user present", () => {
      const r = parseProjectDir("ssh://u@h/p") as RemoteProjectDir;
      expect(formatSshTarget(r)).toBe("u@h");
    });

    it("returns host when no user", () => {
      const r = parseProjectDir("ssh://h/p") as RemoteProjectDir;
      expect(formatSshTarget(r)).toBe("h");
    });
  });

  describe("formatSshPortArg", () => {
    it("returns -p port for non-default port", () => {
      const r = parseProjectDir("ssh://h:2222/p") as RemoteProjectDir;
      expect(formatSshPortArg(r)).toEqual(["-p", "2222"]);
    });

    it("returns empty for default port", () => {
      const r = parseProjectDir("ssh://h/p") as RemoteProjectDir;
      expect(formatSshPortArg(r)).toEqual([]);
    });
  });

  describe("normalizeProjectDir", () => {
    it("normalizes remote to ssh://user@host/path", () => {
      const r = parseProjectDir("ssh://u@h/path");
      expect(normalizeProjectDir(r)).toBe("ssh://u@h/path");
    });

    it("includes port in normalized remote when not 22", () => {
      const r = parseProjectDir("ssh://h:2222/p");
      expect(normalizeProjectDir(r)).toBe("ssh://h:2222/p");
    });

    it("normalizes local to absolute path", () => {
      const r = parseProjectDir("/tmp/proj");
      expect(normalizeProjectDir(r)).toBe("/tmp/proj");
    });
  });
});
