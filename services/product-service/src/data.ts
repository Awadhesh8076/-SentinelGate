import { Product } from './types';

const products: Product[] = [
  { id: 1, name: 'Mechanical Keyboard', price: 129.99, category: 'Electronics', inStock: true },
  { id: 2, name: 'USB-C Hub', price: 49.5, category: 'Accessories', inStock: true },
  { id: 3, name: '27-inch Monitor', price: 299.0, category: 'Electronics', inStock: false },
];

let nextId = 4;

export function getAllProducts(): Product[] {
  return products;
}

export function getProductById(id: number): Product | undefined {
  return products.find((product) => product.id === id);
}

export function createProduct(
  name: string,
  price: number,
  category = 'General',
  inStock = true,
): Product {
  const newProduct: Product = {
    id: nextId++,
    name,
    price,
    category,
    inStock,
  };
  products.push(newProduct);
  return newProduct;
}
