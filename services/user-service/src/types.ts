export interface User {
  id: number;
  name: string;
  email: string;
  role: string;
}

export interface CreateUserBody {
  name?: string;
  email?: string;
  role?: string;
}
