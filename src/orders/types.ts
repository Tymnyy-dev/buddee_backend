type OrderStatus = 'open' | 'assigned' | 'cancelled' | 'completed'

export interface LockedOrder {
  id: string
  passenger_id: string
  driver_id: string | null
  offered_price: number
  status: OrderStatus
}

interface OrderResponse {
  driverId: string
  decision: 'accept' | 'counter' | 'decline'
  price: number | null
  updatedAt: string
  replayed: boolean
}

export interface OrderSnapshot {
  id: string
  pickup: string
  destination: string
  offeredPrice: number
  status: OrderStatus
  driverId: string | null
  finalPrice: number | null
  createdAt: Date
  replayed: boolean
  responses: OrderResponse[]
}

export type DashboardOrder = Pick<OrderSnapshot,
  'id' | 'pickup' | 'destination' | 'offeredPrice' | 'status' | 'driverId' | 'finalPrice' | 'createdAt' | 'replayed' | 'responses'
>
