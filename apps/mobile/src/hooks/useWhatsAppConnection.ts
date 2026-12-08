import { useQuery } from '@tanstack/react-query';
import { whatsappApi } from '../api/endpoints';

export function useWhatsAppConnection() {
  return useQuery({
    queryKey: ['whatsapp', 'connection'],
    queryFn: () => whatsappApi.getConnection(),
    select: (data) => data.connection,
  });
}
