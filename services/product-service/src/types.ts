export interface Product {
  id: number;
  name: string;
  price: number;
  category: string;
  inStock: boolean;
}

export interface CreateProductBody {
  name?: string;
  price?: number;
  category?: string;
  inStock?: boolean;
}
