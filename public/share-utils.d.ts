export function canonicalShareUrl(locationLike: { origin: string; pathname: string }): string;

export function copyShareLink(
  locationLike: { origin: string; pathname: string },
  dependencies?: {
    clipboard?: { writeText(value: string): Promise<void> };
    document?: {
      body: { append(node: unknown): void };
      createElement(tag: string): {
        value: string;
        style: Record<string, string>;
        setAttribute(name: string, value: string): void;
        select(): void;
        remove(): void;
      };
      execCommand(command: string): boolean;
    };
  },
): Promise<boolean>;
