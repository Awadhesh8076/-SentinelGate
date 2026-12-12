import { User } from './types';

const users: User[] = [
  { id: 1, name: 'Alice Johnson', email: 'alice@example.com', role: 'admin' },
  { id: 2, name: 'Bob Smith', email: 'bob@example.com', role: 'developer' },
  { id: 3, name: 'Charlie Davis', email: 'charlie@example.com', role: 'viewer' },
];

let nextId = 4;

export function getAllUsers(): User[] {
  return users;
}

export function getUserById(id: number): User | undefined {
  return users.find((user) => user.id === id);
}

export function createUser(name: string, email: string, role = 'viewer'): User {
  const newUser: User = {
    id: nextId++,
    name,
    email,
    role,
  };
  users.push(newUser);
  return newUser;
}
