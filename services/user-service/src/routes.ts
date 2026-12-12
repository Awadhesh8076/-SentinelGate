import { FastifyInstance } from 'fastify';
import { createUser, getAllUsers, getUserById } from './data';
import { CreateUserBody } from './types';

export async function userRoutes(app: FastifyInstance): Promise<void> {
  app.get('/health', async () => {
    return {
      status: 'ok',
      service: 'user-service',
      timestamp: new Date().toISOString(),
    };
  });

  app.get('/users', async () => {
    const users = getAllUsers();
    return {
      count: users.length,
      users,
    };
  });

  app.get<{ Params: { id: string } }>('/users/:id', async (request, reply) => {
    const id = Number(request.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return reply.status(400).send({ error: 'Invalid user ID' });
    }

    const user = getUserById(id);
    if (!user) {
      return reply.status(404).send({ error: 'User not found' });
    }

    return { user };
  });

  app.post<{ Body: CreateUserBody }>('/users', async (request, reply) => {
    const { name, email, role } = request.body || {};

    if (!name || !email) {
      return reply.status(400).send({
        error: 'Both "name" and "email" are required',
      });
    }

    const newUser = createUser(name.trim(), email.trim(), role?.trim() || 'viewer');
    return reply.status(201).send({ user: newUser });
  });
}
