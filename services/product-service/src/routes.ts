import { FastifyInstance } from 'fastify';
import { createProduct, getAllProducts, getProductById } from './data';
import { CreateProductBody } from './types';

export async function productRoutes(app: FastifyInstance): Promise<void> {
  app.get('/health', async () => {
    return {
      status: 'ok',
      service: 'product-service',
      timestamp: new Date().toISOString(),
    };
  });

  app.get('/products', async () => {
    const products = getAllProducts();
    return {
      count: products.length,
      products,
    };
  });

  app.get<{ Params: { id: string } }>('/products/:id', async (request, reply) => {
    const id = Number(request.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return reply.status(400).send({ error: 'Invalid product ID' });
    }

    const product = getProductById(id);
    if (!product) {
      return reply.status(404).send({ error: 'Product not found' });
    }

    return { product };
  });

  app.post<{ Body: CreateProductBody }>('/products', async (request, reply) => {
    const { name, price, category, inStock } = request.body || {};

    if (!name || typeof price !== 'number' || Number.isNaN(price) || price < 0) {
      return reply.status(400).send({
        error: 'Valid "name" (string) and "price" (non-negative number) are required',
      });
    }

    const newProduct = createProduct(
      name.trim(),
      price,
      category?.trim() || 'General',
      inStock ?? true,
    );
    return reply.status(201).send({ product: newProduct });
  });
}
