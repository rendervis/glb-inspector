export type Status = 'pass' | 'warning' | 'error';

export interface Finding {
  id: string;
  title: string;
  status: Status;
  message: string;
  details?: string[];
}
