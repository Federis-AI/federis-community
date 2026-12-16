import type { User } from "@federis/contracts";

import type { UserDirectory } from "../domain/ports.js";

export class InMemoryUserDirectory implements UserDirectory {
  constructor(private readonly users: User[]) {}

  getUserById(userId: string): User | undefined {
    return this.users.find((user) => user.id === userId);
  }

  listUsers(): User[] {
    return [...this.users];
  }

  replaceAll(users: User[]): void {
    this.users.splice(0, this.users.length, ...users);
  }
}
