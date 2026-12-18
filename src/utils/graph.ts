/* eslint-disable max-classes-per-file */
export class GraphVertex<T = string> {
  public readonly value: T

  constructor(value: T) {
    this.value = value
  }

  getKey(): string {
    return String(this.value)
  }
}

export class GraphEdge<T = string> {
  public readonly startVertex: GraphVertex<T>

  public readonly endVertex: GraphVertex<T>

  constructor(startVertex: GraphVertex<T>, endVertex: GraphVertex<T>) {
    this.startVertex = startVertex
    this.endVertex = endVertex
  }
}

export class Graph<T = string> {
  private readonly isDirected: boolean

  private readonly vertices = new Map<string, GraphVertex<T>>()

  private readonly adjacency = new Map<string, Set<string>>()

  constructor(isDirected = false) {
    this.isDirected = isDirected
  }

  addVertex(vertex: GraphVertex<T>): this {
    const key = vertex.getKey()
    if (!this.vertices.has(key)) {
      this.vertices.set(key, vertex)
      this.adjacency.set(key, new Set())
    }
    return this
  }

  getVertexByKey(vertexKey: string): GraphVertex<T> | undefined {
    return this.vertices.get(vertexKey)
  }

  addEdge(edge: GraphEdge<T>): this {
    this.addVertex(edge.startVertex)
    this.addVertex(edge.endVertex)
    const startKey = edge.startVertex.getKey()
    const endKey = edge.endVertex.getKey()
    this.adjacency.get(startKey)?.add(endKey)
    if (!this.isDirected) {
      this.adjacency.get(endKey)?.add(startKey)
    }
    return this
  }

  *findAllPath(startVertex?: GraphVertex<T>, endVertex?: GraphVertex<T>, maxLength?: number): IterableIterator<GraphVertex<T>[]> {
    if (!startVertex || !endVertex) {
      return
    }
    const startKey = startVertex.getKey()
    const endKey = endVertex.getKey()
    if (!this.vertices.has(startKey) || !this.vertices.has(endKey)) {
      return
    }
    if (maxLength !== undefined && maxLength < 1) {
      return
    }

    const visited = new Set<string>([startKey])
    const currentPath: GraphVertex<T>[] = [this.vertices.get(startKey)!]
    const { adjacency, vertices } = this

    function* dfs(currentKey: string): IterableIterator<GraphVertex<T>[]> {
      if (currentKey === endKey) {
        yield [...currentPath]
        return
      }
      if (maxLength !== undefined && currentPath.length >= maxLength) {
        return
      }
      const neighbors = adjacency.get(currentKey)
      if (!neighbors) {
        return
      }
      for (const nextKey of neighbors) {
        if (visited.has(nextKey)) {
          continue
        }
        const nextVertex = vertices.get(nextKey)
        if (!nextVertex) {
          continue
        }
        visited.add(nextKey)
        currentPath.push(nextVertex)
        yield* dfs(nextKey)
        currentPath.pop()
        visited.delete(nextKey)
      }
    }

    yield* dfs(startKey)
  }
}
